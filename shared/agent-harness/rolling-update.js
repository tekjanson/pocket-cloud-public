"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { buildHarnessChildEnv } = require("./binary");
const { DEFAULT_MODELS, agyDriver } = require("./drivers/agy");
const { getModelTiers } = require("./model-tiers");

const DEFAULT_RELEASES_URL = "https://antigravity.google/api/releases.json";
const EFFORT_SKIP_KEYS = new Set(["adoptedModelRelease"]);

function sha256Short(input) {
  return crypto
    .createHash("sha256")
    .update(typeof input === "string" ? input : JSON.stringify(input ?? ""), "utf8")
    .digest("hex")
    .slice(0, 16);
}

function parseSemverParts(raw) {
  const m = String(raw || "").trim().match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function stripAnsi(raw) {
  return String(raw || "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\r/g, "\n");
}

function parseAgyModelsOutput(raw) {
  const text = stripAnsi(raw);
  const seen = new Set();
  const models = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/^[\u2800-\u28FF\s]+/, "").trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    let id = "";
    let label = "";
    const tabIdx = line.indexOf("\t");
    if (tabIdx > 0) {
      id = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const m = line.match(/^([a-z0-9][a-z0-9._-]{2,})\s{2,}(.+)$/i);
      if (m) {
        id = m[1].trim();
        label = m[2].trim();
      }
    }
    if (!id || !/^[a-z0-9][a-z0-9._-]{2,}$/i.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: label || id });
  }
  return models;
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

function readEnvValue(filePath, key) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    const re = new RegExp(`^\\s*${key}\\s*=\\s*(.*)\\s*$`);
    for (const line of lines) {
      const m = line.match(re);
      if (m) return m[1].trim().replace(/^['"]|['"]$/g, "");
    }
    return undefined;
  } catch {
    return null;
  }
}

function upsertEnvValue(filePath, key, value) {
  const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const lines = raw ? raw.split(/\r?\n/) : [];
  const re = new RegExp(`^\\s*${key}\\s*=`);
  let found = false;
  const next = lines.map((line) => {
    if (re.test(line)) {
      found = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!found) {
    if (next.length && next[next.length - 1] !== "") {
      next.push(`${key}=${value}`);
    } else if (next.length) {
      next[next.length - 1] = `${key}=${value}`;
      next.push("");
    } else {
      next.push(`${key}=${value}`);
    }
  }
  const content = next.join("\n").replace(/\n*$/, "\n");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function defaultRunCmd(bin, args, { timeoutMs = 12000, homeDir = os.homedir(), env = process.env } = {}) {
  return new Promise((resolve) => {
    const resolvedBin = (() => {
      if (bin === "agy") {
        const res = agyDriver.resolveBinary({ homeDir, env });
        return res ? res.bin : bin;
      }
      return bin;
    })();
    execFile(
      resolvedBin,
      args,
      {
        timeout: timeoutMs,
        env: buildHarnessChildEnv({ homeDir, baseEnv: env }),
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ""),
          stderr: String(stderr || ""),
          error: err ? err.message : null,
        });
      }
    );
  });
}

function computeConfigDrift({ homeDir, clusterDir, tiers }) {
  const drift = [];

  const settingsPath = path.join(homeDir, ".gemini", "antigravity-cli", "settings.json");
  if (fs.existsSync(settingsPath)) {
    const settings = readJsonSafe(settingsPath, {}) || {};
    const orch = settings.orchestrator && typeof settings.orchestrator === "object" ? settings.orchestrator : {};
    const plannerCur = String(orch.planner || "");
    const executorCur = String(orch.executor || "");
    if (plannerCur !== tiers.orchestratorPlanner) {
      drift.push({
        target: settingsPath,
        key: "orchestrator.planner",
        current: plannerCur || null,
        expected: tiers.orchestratorPlanner,
      });
    }
    if (executorCur !== tiers.orchestratorExecutor) {
      drift.push({
        target: settingsPath,
        key: "orchestrator.executor",
        current: executorCur || null,
        expected: tiers.orchestratorExecutor,
      });
    }
  }

  const guardianPath = path.join(clusterDir, "guardian-config.json");
  if (fs.existsSync(guardianPath)) {
    const g = readJsonSafe(guardianPath, {}) || {};
    const cur = String(g.model || "");
    if (cur !== tiers.balanced) {
      drift.push({
        target: guardianPath,
        key: "model",
        current: cur || null,
        expected: tiers.balanced,
      });
    }
  }

  const userTwinPath = path.join(clusterDir, "data", "user-twin", "config.json");
  if (fs.existsSync(userTwinPath)) {
    const ut = readJsonSafe(userTwinPath, {}) || {};
    const cur = String(ut.agyModel || "");
    if (cur !== tiers.json) {
      drift.push({
        target: userTwinPath,
        key: "agyModel",
        current: cur || null,
        expected: tiers.json,
      });
    }
  }

  const evenEnvPath = path.join(homeDir, "apps", "even-caster", ".env");
  if (fs.existsSync(evenEnvPath)) {
    const cur = readEnvValue(evenEnvPath, "HUD_INGEST_MODEL");
    if (cur !== tiers.fast) {
      drift.push({
        target: evenEnvPath,
        key: "HUD_INGEST_MODEL",
        current: cur === undefined ? null : cur,
        expected: tiers.fast,
      });
    }
  }

  return drift;
}

async function checkRollingStatus({
  fetchFn = globalThis.fetch,
  runCmd = defaultRunCmd,
  homeDir = os.homedir(),
  clusterDir = path.join(homeDir, ".cluster"),
  releasesUrl = DEFAULT_RELEASES_URL,
  disableNetwork = false,
} = {}) {
  const checkedAt = new Date().toISOString();
  const tiers = getModelTiers({ clusterDir });
  const statePath = path.join(clusterDir, "data", "agy-rolling-update", "state.json");
  const state = readJsonSafe(statePath, {}) || {};
  const errors = [];

  let releasesData = null;
  if (!disableNetwork && typeof fetchFn === "function") {
    try {
      const res = await fetchFn(releasesUrl, {
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        errors.push(`releases_http_${res.status}`);
      } else {
        releasesData = await res.json();
      }
    } catch (err) {
      errors.push(`releases_fetch_failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  const verRes = await runCmd("agy", ["--version"], { timeoutMs: 12000, homeDir });
  const verMatch = verRes && verRes.ok ? String(verRes.stdout || "").match(/(\d+\.\d+\.\d+)/) : null;
  const localCliVersion = verMatch ? verMatch[1] : null;
  if (!verRes || !verRes.ok) {
    errors.push(`agy_version_failed: ${(verRes && verRes.error) || "unavailable"}`);
  }

  const modelsRes = await runCmd("agy", ["models"], { timeoutMs: 12000, homeDir });
  const availableModels = modelsRes && modelsRes.ok ? parseAgyModelsOutput(modelsRes.stdout) : [];
  if (!modelsRes || !modelsRes.ok) {
    errors.push(`agy_models_failed: ${(modelsRes && modelsRes.error) || "unavailable"}`);
  }

  const latestObj = releasesData && releasesData.latest && typeof releasesData.latest === "object"
    ? releasesData.latest
    : {};
  const latestCliVersion = latestObj.cli && latestObj.cli.version ? String(latestObj.cli.version).trim() : null;
  const latestModelRelease = latestObj.models && latestObj.models.version ? String(latestObj.models.version).trim() : null;
  const latestModelReleaseDate = latestObj.models && latestObj.models.date ? String(latestObj.models.date).trim() : null;
  const adoptedModelRelease = String(tiers.adoptedModelRelease || "");

  const cliUpdateAvailable = Boolean(
    latestCliVersion && localCliVersion && compareSemver(latestCliVersion, localCliVersion) > 0
  );
  const newModelRelease = Boolean(latestModelRelease && latestModelRelease !== adoptedModelRelease);

  const knownModelIds = new Set(DEFAULT_MODELS.map((m) => m.id));
  if (Array.isArray(state.knownModels)) {
    for (const id of state.knownModels) {
      if (typeof id === "string" && id.trim()) knownModelIds.add(id.trim());
    }
  }
  for (const [k, v] of Object.entries(tiers)) {
    if (EFFORT_SKIP_KEYS.has(k)) continue;
    if (typeof v === "string" && v.trim()) knownModelIds.add(v.trim());
  }

  const newModels = availableModels.filter((m) => !knownModelIds.has(m.id));

  const availableIdSet = new Set(availableModels.map((m) => m.id));
  const removedModels = [];
  if (availableModels.length > 0) {
    for (const [k, v] of Object.entries(tiers)) {
      if (EFFORT_SKIP_KEYS.has(k)) continue;
      if (typeof v === "string" && v.trim() && !availableIdSet.has(v.trim())) {
        removedModels.push({ tier: k, model: v.trim() });
      }
    }
  }

  const configDrift = computeConfigDrift({ homeDir, clusterDir, tiers });
  const needsUpdate = Boolean(
    cliUpdateAvailable ||
      newModelRelease ||
      newModels.length > 0 ||
      removedModels.length > 0 ||
      configDrift.length > 0
  );

  const changeFingerprint = sha256Short({
    latestCliVersion,
    latestModelRelease,
    availableModelIds: availableModels.map((m) => m.id).sort(),
    driftKeys: configDrift.map((d) => `${d.target}:${d.key}=${d.current}`).sort(),
  });

  const latestReleasesSummary = {
    cli: latestObj.cli
      ? { version: latestObj.cli.version || null, date: latestObj.cli.date || null }
      : null,
    models: latestObj.models
      ? { version: latestObj.models.version || null, date: latestObj.models.date || null }
      : null,
    hub: latestObj.hub
      ? { version: latestObj.hub.version || null, date: latestObj.hub.date || null }
      : null,
  };

  return {
    ok: true,
    checkedAt,
    needsUpdate,
    cliUpdateAvailable,
    localCliVersion,
    latestCliVersion,
    latestModelRelease,
    latestModelReleaseDate,
    adoptedModelRelease,
    newModelRelease,
    availableModelsCount: availableModels.length,
    newModels,
    removedModels,
    configDrift,
    tiers,
    changeFingerprint,
    latestReleasesSummary,
    errors,
  };
}

async function applyRuntimeSync({
  homeDir = os.homedir(),
  clusterDir = path.join(homeDir, ".cluster"),
  updateCli = false,
  runCmd = defaultRunCmd,
} = {}) {
  const tiers = getModelTiers({ clusterDir });
  const updated = [];

  const settingsPath = path.join(homeDir, ".gemini", "antigravity-cli", "settings.json");
  const existingSettings = readJsonSafe(settingsPath, {}) || {};
  const existingOrch = existingSettings.orchestrator && typeof existingSettings.orchestrator === "object"
    ? existingSettings.orchestrator
    : {};
  if (
    existingOrch.planner !== tiers.orchestratorPlanner ||
    existingOrch.executor !== tiers.orchestratorExecutor
  ) {
    const nextSettings = {
      ...existingSettings,
      orchestrator: {
        ...existingOrch,
        planner: tiers.orchestratorPlanner,
        executor: tiers.orchestratorExecutor,
      },
    };
    writeJsonAtomic(settingsPath, nextSettings);
    updated.push({
      target: settingsPath,
      key: "orchestrator",
      from: { planner: existingOrch.planner || null, executor: existingOrch.executor || null },
      to: { planner: tiers.orchestratorPlanner, executor: tiers.orchestratorExecutor },
    });
  }

  const guardianPath = path.join(clusterDir, "guardian-config.json");
  if (fs.existsSync(guardianPath)) {
    const g = readJsonSafe(guardianPath, {}) || {};
    if (g.model !== tiers.balanced) {
      const from = g.model || null;
      writeJsonAtomic(guardianPath, { ...g, model: tiers.balanced });
      updated.push({ target: guardianPath, key: "model", from, to: tiers.balanced });
    }
  }

  const userTwinPath = path.join(clusterDir, "data", "user-twin", "config.json");
  if (fs.existsSync(userTwinPath)) {
    const ut = readJsonSafe(userTwinPath, {}) || {};
    if (ut.agyModel !== tiers.json) {
      const from = ut.agyModel || null;
      writeJsonAtomic(userTwinPath, { ...ut, agyModel: tiers.json });
      updated.push({ target: userTwinPath, key: "agyModel", from, to: tiers.json });
    }
  }

  const evenEnvPath = path.join(homeDir, "apps", "even-caster", ".env");
  if (fs.existsSync(evenEnvPath)) {
    const cur = readEnvValue(evenEnvPath, "HUD_INGEST_MODEL");
    if (cur !== tiers.fast) {
      upsertEnvValue(evenEnvPath, "HUD_INGEST_MODEL", tiers.fast);
      updated.push({
        target: evenEnvPath,
        key: "HUD_INGEST_MODEL",
        from: cur === undefined ? null : cur,
        to: tiers.fast,
      });
    }
  }

  let cliUpdate = null;
  if (updateCli) {
    const res = await runCmd("agy", ["update"], { timeoutMs: 120000, homeDir });
    cliUpdate = {
      ok: Boolean(res && res.ok),
      output: String((res && (res.stdout || res.stderr)) || "").trim().slice(0, 1000),
      error: (res && res.error) || null,
    };
  }

  const statePath = path.join(clusterDir, "data", "agy-rolling-update", "state.json");
  const prevState = readJsonSafe(statePath, {}) || {};
  const nextState = {
    ...prevState,
    lastSyncedAt: new Date().toISOString(),
    adoptedModelRelease: tiers.adoptedModelRelease,
    tiers,
    changes: updated,
    lastCliUpdate: cliUpdate || prevState.lastCliUpdate || null,
  };
  writeJsonAtomic(statePath, nextState);

  return {
    ok: true,
    updated,
    cliUpdate,
    tiers,
  };
}

module.exports = {
  DEFAULT_RELEASES_URL,
  compareSemver,
  parseAgyModelsOutput,
  checkRollingStatus,
  applyRuntimeSync,
};
