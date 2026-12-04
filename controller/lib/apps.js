"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { REPO_ROOT, filterNodes, getNode, nodeRequest } = require("./cluster");
const { deployDirectoryToNodes } = require("./ops");

const CATALOG_PATH = path.join(REPO_ROOT, "apps", "catalog.json");
const LOCAL_CATALOG_PATH = path.join(REPO_ROOT, "inventory", "apps.local.json");
const VERSION_HISTORY_PATH = path.join(REPO_ROOT, "apps", "version-history.json");

function isPlainObj(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function mergeAppSpec(baseSpec, localSpec) {
  const out = { ...(baseSpec || {}) };
  if (!isPlainObj(localSpec)) return out;
  for (const [k, v] of Object.entries(localSpec)) {
    if (isPlainObj(v) && isPlainObj(out[k])) {
      out[k] = { ...out[k], ...v };
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function loadAppManifest(appDir) {
  const manifestPath = path.join(path.resolve(appDir || "."), "pocket-cloud-app.json");
  if (!fs.existsSync(manifestPath)) return null;
  return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
}

function loadCatalog(opts = {}) {
  const apps = {};
  if (fs.existsSync(CATALOG_PATH)) {
    const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
    Object.assign(apps, raw.apps || {});
  }
  // Discover standalone companion apps placed under apps/<name>/ via pocket-cloud-app.json
  const appsDir = path.join(REPO_ROOT, "apps");
  if (fs.existsSync(appsDir)) {
    try {
      for (const ent of fs.readdirSync(appsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const manifest = loadAppManifest(path.join(appsDir, ent.name));
        if (!manifest) continue;
        const appId = manifest.name || manifest.id || ent.name;
        const defaultSpec = {
          name: appId,
          displayName: manifest.displayName || appId,
          description: manifest.description || "",
          version: manifest.version || "1.0.0",
          port: manifest.port,
          basePath: manifest.basePath || `/${appId}`,
          hostname: manifest.hostname || `${appId}.local`,
          routePrefix: manifest.routePrefix || `/${appId}`,
          defaultRole: manifest.defaultRole || null,
          defaultNode: manifest.defaultNode || null,
          command: manifest.command,
          defaultEnv: manifest.defaultEnv || {},
          npmInstall: Boolean(manifest.npmInstall),
          pipInstall: Boolean(manifest.pipInstall),
          includePaths: manifest.includePaths || ["."],
          excludePatterns: manifest.excludePatterns || ["node_modules", ".git", ".env"],
          sourceDir: manifest.sourceDir || path.join("apps", ent.name),
        };
        apps[appId] = apps[appId] ? mergeAppSpec(defaultSpec, apps[appId]) : defaultSpec;
      }
    } catch {
      // ignore unreadable optional apps directory
    }
  }
  const localPath = opts.localCatalogPath !== undefined ? opts.localCatalogPath : LOCAL_CATALOG_PATH;
  if (localPath && fs.existsSync(localPath)) {
    try {
      const localRaw = JSON.parse(fs.readFileSync(localPath, "utf8"));
      const localApps = (localRaw && localRaw.apps) || {};
      for (const [name, localSpec] of Object.entries(localApps)) {
        if (apps[name]) {
          apps[name] = mergeAppSpec(apps[name], localSpec);
        } else if (isPlainObj(localSpec)) {
          apps[name] = localSpec;
        }
      }
    } catch {
      // ignore malformed optional local override
    }
  }
  return { apps };
}

async function listClusterApps() {
  try {
    const res = await fetch("http://pocket-cloud.local:8080/api/cluster/apps", {
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) return await res.json();
  } catch {
    // fallback below
  }
  const nodes = filterNodes({});
  for (const n of nodes) {
    try {
      const r = await nodeRequest(n, "GET", "/api/cluster/apps", null, { timeoutMs: 4000 });
      if (r.ok && r.data) return r.data;
    } catch {
      // try next node
    }
  }
  throw new Error("Unable to reach any cluster node to list apps");
}

function parseSemver(ver) {
  const m = String(ver || "")
    .trim()
    .replace(/^v/i, "")
    .match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return {
    major: parseInt(m[1], 10),
    minor: parseInt(m[2], 10),
    patch: parseInt(m[3], 10),
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  return 0;
}

function bumpSemver(ver, level = "patch") {
  const p = parseSemver(ver) || { major: 1, minor: 0, patch: 0 };
  const lvl = String(level || "patch").toLowerCase();
  if (lvl === "major") return `${p.major + 1}.0.0`;
  if (lvl === "minor") return `${p.major}.${p.minor + 1}.0`;
  if (lvl === "patch") return `${p.major}.${p.minor}.${p.patch + 1}`;
  throw new Error(`Unsupported semver bump level '${level}' (expected patch, minor, or major)`);
}

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function resolveAppVersion(sourceAbsDir, fallbackVersion = "1.0.0") {
  const pkgPath = path.join(sourceAbsDir, "package.json");
  let pkgVer = null;
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      if (pkg && pkg.version) pkgVer = String(pkg.version);
    } catch {}
  }
  if (pkgVer && fallbackVersion) {
    return compareSemver(pkgVer, fallbackVersion) >= 0 ? pkgVer : String(fallbackVersion);
  }
  return pkgVer || String(fallbackVersion || "1.0.0");
}

function loadVersionHistory(historyPath = VERSION_HISTORY_PATH) {
  if (!fs.existsSync(historyPath)) {
    return { schemaVersion: 1, core: {}, apps: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    return {
      schemaVersion: raw.schemaVersion || 1,
      backfilledAt: raw.backfilledAt || null,
      core: raw.core || {},
      apps: raw.apps || {},
    };
  } catch {
    return { schemaVersion: 1, core: {}, apps: {} };
  }
}

function appendVersionHistoryEntry(appName, entry, historyPath = VERSION_HISTORY_PATH) {
  const history = loadVersionHistory(historyPath);
  if (!history.apps[appName]) {
    history.apps[appName] = { currentVersion: entry.version, releases: [] };
  }
  history.apps[appName].currentVersion = entry.version;
  if (!Array.isArray(history.apps[appName].releases)) {
    history.apps[appName].releases = [];
  }
  history.apps[appName].releases.push(entry);
  writeJsonAtomic(historyPath, history);
  return history.apps[appName];
}

function bumpAppVersion(
  appName,
  { bump = "patch", version = null, summary = null, catalogPath = CATALOG_PATH, historyPath = null, repoRoot = REPO_ROOT } = {}
) {
  if (!fs.existsSync(catalogPath)) {
    throw new Error(`Catalog file not found: ${catalogPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  const spec = raw.apps && raw.apps[appName];
  if (!spec) {
    throw new Error(`App '${appName}' not found in ${catalogPath}`);
  }

  const resolvedRepoRoot = path.resolve(repoRoot);
  const localDir = path.resolve(resolvedRepoRoot, spec.sourceDir || ".");
  const previousVersion = resolveAppVersion(localDir, spec.version || "1.0.0");

  let nextVersion;
  if (version) {
    const clean = String(version).trim().replace(/^v/i, "");
    if (!parseSemver(clean)) {
      throw new Error(`Invalid explicit semver '${version}' (expected X.Y.Z)`);
    }
    nextVersion = clean;
  } else {
    nextVersion = bumpSemver(previousVersion, bump);
  }

  spec.version = nextVersion;
  writeJsonAtomic(catalogPath, raw);
  const updatedFiles = [catalogPath];

  const isInRepo = localDir === resolvedRepoRoot || localDir.startsWith(resolvedRepoRoot + path.sep);
  const pkgPath = path.join(localDir, "package.json");
  if (isInRepo && fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    pkg.version = nextVersion;
    writeJsonAtomic(pkgPath, pkg);
    updatedFiles.push(pkgPath);
  }

  const resolvedHistoryPath = historyPath || path.join(path.dirname(catalogPath), "version-history.json");
  let shortCommit = null;
  try {
    shortCommit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: resolvedRepoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {}
  const nowIso = new Date().toISOString();
  appendVersionHistoryEntry(
    appName,
    {
      version: nextVersion,
      previousVersion,
      date: nowIso.slice(0, 10),
      timestamp: nowIso,
      bump: version ? "explicit" : bump,
      commit: shortCommit,
      summary: summary || "Automated deploy/version bump",
    },
    resolvedHistoryPath
  );
  updatedFiles.push(resolvedHistoryPath);

  return {
    appName,
    previousVersion,
    version: nextVersion,
    bump: version ? "explicit" : bump,
    updatedFiles,
  };
}

async function deployCatalogApp(
  appName,
  { target = "all", role = null, envOverrides = {}, bump = "patch", noBump = false, version: explicitVersion = null, summary = null, logger = () => {} } = {}
) {
  const catalog = loadCatalog();
  const spec = catalog.apps[appName];
  if (!spec) {
    throw new Error(`App '${appName}' not found in catalog, apps/*/pocket-cloud-app.json, or ${LOCAL_CATALOG_PATH}`);
  }

  const resolvedRole = role || (target === "all" && spec.defaultRole ? spec.defaultRole : null);
  const resolvedTarget = target === "all" && !resolvedRole && spec.defaultNode ? spec.defaultNode : target;
  const relSourceDir = spec.sourceDir || path.join("apps", appName);
  const localDir = path.resolve(REPO_ROOT, relSourceDir);
  if (!fs.existsSync(localDir)) {
    throw new Error(`Source directory not found for '${appName}': ${localDir} (clone standalone app repo into apps/${appName} or set sourceDir in inventory/apps.local.json)`);
  }

  const mergedEnv = {
    ...(spec.defaultEnv || {}),
    ...(envOverrides || {}),
  };

  let previousVersion = resolveAppVersion(localDir, spec.version || "1.0.0");
  let version = previousVersion;
  let versionBumped = false;
  const shouldBump = !noBump && bump !== "none" && bump !== false;
  if (shouldBump) {
    const bumpRes = bumpAppVersion(appName, {
      bump: typeof bump === "string" ? bump : "patch",
      version: explicitVersion || null,
      summary: summary || null,
    });
    previousVersion = bumpRes.previousVersion;
    version = bumpRes.version;
    versionBumped = true;
    logger(`[apps] Version auto-incremented: ${appName} v${previousVersion} -> v${version}`);
  } else if (explicitVersion) {
    version = String(explicitVersion).trim().replace(/^v/i, "");
  }

  logger(`[apps] Packaging '${spec.displayName || appName}' v${version} from ${localDir}...`);
  const deployRes = await deployDirectoryToNodes({
    target: resolvedTarget,
    role: resolvedRole,
    localDir,
    includePaths: spec.includePaths || ["."],
    excludePatterns: spec.excludePatterns || ["node_modules", ".git", ".env"],
    appName: spec.name || appName,
    command: spec.command,
    port: spec.port,
    env: mergedEnv,
    mergeEnv: spec.mergeEnv !== false,
    npmInstall: Boolean(spec.npmInstall),
    pipInstall: Boolean(spec.pipInstall),
    registerService: true,
    displayName: spec.displayName || appName,
    description: spec.description || "",
    hostname: spec.hostname || `${appName}.local`,
    routePrefix: spec.routePrefix || `/apps/${appName}`,
    basePath: spec.basePath || "",
    stripPrefix: spec.stripPrefix,
    healthPath: spec.healthPath || "/",
    icon: spec.icon || appName.slice(0, 2).toUpperCase(),
    color: spec.color || "#3b82f6",
    version,
    sharedLibs: spec.sharedLibs || [],
  });

  // Optionally generate server/build-info.json & git-source directories cleanly
  const nodes = resolvedTarget === "all" ? filterNodes({ role: resolvedRole }) : [getNode(resolvedTarget)];
  if (spec.generateBuildInfo) {
    let gitHash = "";
    let gitRepo = "";
    try {
      gitHash = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: localDir, encoding: "utf8" }).trim();
    } catch {}
    try {
      gitRepo = execFileSync("git", ["remote", "get-url", "origin"], { cwd: localDir, encoding: "utf8" })
        .trim()
        .replace(/^git@github\.com:/, "https://github.com/")
        .replace(/\.git$/, "");
    } catch {}
    const buildInfoJson = JSON.stringify({
      hash: gitHash,
      repo: gitRepo,
      builtAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
    const b64Info = Buffer.from(buildInfoJson, "utf8").toString("base64");
    const safeName = spec.name || appName;
    for (const r of deployRes.results) {
      if (!r.ok) continue;
      const nodeObj = nodes.find((n) => n.id === r.nodeId);
      if (!nodeObj) continue;
      await nodeRequest(
        nodeObj,
        "POST",
        "/api/exec",
        {
          command: `mkdir -p "$HOME/apps/${safeName}/server/.git-repo" "$HOME/apps/${safeName}/server/.git-checkout" && printf '%s' '${b64Info}' | base64 -d > "$HOME/apps/${safeName}/server/build-info.json"`,
        },
        { timeoutMs: 20000 }
      ).catch(() => {});
      await nodeRequest(
        nodeObj,
        "POST",
        `/api/services/${encodeURIComponent(safeName)}/restart`,
        {},
        { timeoutMs: 20000 }
      ).catch(() => {});
    }
  }

  // Verify direct app health on each deployed node
  for (const r of deployRes.results) {
    if (!r.ok) continue;
    const nodeObj = nodes.find((n) => n.id === r.nodeId);
    if (nodeObj && spec.port) {
      const host = nodeObj.lanIp || nodeObj.tailscaleIp || nodeObj.mdnsHost;
      const healthPath = spec.healthPath || "/";
      let healthy = false;
      for (let i = 0; i < 8; i += 1) {
        try {
          const check = await fetch(`http://${host}:${spec.port}${healthPath}`, {
            signal: AbortSignal.timeout(2500),
          });
          if (check.ok) {
            healthy = true;
            break;
          }
        } catch {}
        await new Promise((res) => setTimeout(res, 1000));
      }
      r.appHealthy = healthy;
      r.directUrl = `http://${host}:${spec.port}${healthPath}`;
    }
  }

  // Trigger cluster overview refresh on leader/first healthy node so cluster-apps.json & mDNS update immediately
  try {
    await fetch("http://pocket-cloud.local:8080/api/cluster/apps", { signal: AbortSignal.timeout(4000) });
  } catch {
    if (nodes[0]) {
      await nodeRequest(nodes[0], "GET", "/api/cluster/apps", null, { timeoutMs: 4000 }).catch(() => {});
    }
  }

  return {
    ...deployRes,
    version,
    previousVersion,
    versionBumped,
  };
}

async function appAction(appName, action, { target = "all", purgeFiles = false } = {}) {
  if (!["start", "stop", "restart", "enable", "disable", "rollback", "remove"].includes(action)) {
    throw new Error(`Unsupported app action '${action}'`);
  }

  let dockerEntry = null;
  try {
    const clusterList = await listClusterApps();
    dockerEntry = ((clusterList && clusterList.apps) || []).find(
      (a) => a && a.runtime === "docker" && (a.name === appName || a.containerName === appName)
    ) || null;
  } catch {
    dockerEntry = null;
  }

  let nodes = target === "all" ? filterNodes({}) : [getNode(target)];
  if (dockerEntry) {
    if (!["start", "stop", "restart"].includes(action)) {
      throw new Error(
        `Action '${action}' is not supported for Docker container '${dockerEntry.containerName || appName}' (use start, stop, or restart)`
      );
    }
    if (target === "all" && Array.isArray(dockerEntry.instances) && dockerEntry.instances.length) {
      const hostIds = new Set(dockerEntry.instances.map((i) => i.nodeId).filter(Boolean));
      const matched = nodes.filter((n) => hostIds.has(n.id));
      if (matched.length) nodes = matched;
    }
  }

  const results = await Promise.all(
    nodes.map(async (node) => {
      try {
        let method = "POST";
        let apiPath = `/api/services/${encodeURIComponent(appName)}/${encodeURIComponent(action)}`;
        let body = {};
        if (dockerEntry) {
          apiPath = `/api/docker/containers/${encodeURIComponent(dockerEntry.containerName || appName)}/${encodeURIComponent(action)}`;
        } else if (action === "rollback") {
          apiPath = `/api/apps/${encodeURIComponent(appName)}/rollback`;
        } else if (action === "remove") {
          method = "DELETE";
          apiPath = `/api/apps/${encodeURIComponent(appName)}?purgeFiles=${purgeFiles ? "1" : "0"}`;
          body = { purgeFiles };
        }
        const r = await nodeRequest(node, method, apiPath, body, { timeoutMs: 20000 });
        return { nodeId: node.id, ok: r.ok, via: r.via, data: r.data };
      } catch (err) {
        return { nodeId: node.id, ok: false, error: err.message };
      }
    })
  );
  return { ok: results.every((r) => r.ok), appName, action, results };
}

async function setAppEnv(appName, envObj, { target = "all", role = null, restart = true } = {}) {
  const catalog = loadCatalog();
  const spec = catalog.apps[appName];
  const resolvedRole = role || (target === "all" && spec && spec.defaultRole ? spec.defaultRole : null);
  const resolvedTarget = target === "all" && !resolvedRole && spec && spec.defaultNode ? spec.defaultNode : target;
  const nodes = resolvedTarget === "all" ? filterNodes({ role: resolvedRole }) : [getNode(resolvedTarget)];
  const results = await Promise.all(
    nodes.map(async (node) => {
      try {
        const r = await nodeRequest(
          node,
          "POST",
          `/api/apps/${encodeURIComponent(appName)}/env`,
          { env: envObj, restart },
          { timeoutMs: 20000 }
        );
        return { nodeId: node.id, ok: r.ok, via: r.via, data: r.data };
      } catch (err) {
        return { nodeId: node.id, ok: false, error: err.message };
      }
    })
  );
  return { ok: results.every((r) => r.ok), appName, results };
}

function parseEnvFile(filePath) {
  const out = {};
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

async function syncEnvFileToApp(appName, envFilePath, { keys = null, overrides = {}, target = "all", restart = true } = {}) {
  const absEnv = path.resolve(envFilePath);
  if (!fs.existsSync(absEnv)) {
    throw new Error(`Env file not found: ${absEnv}`);
  }
  const parsed = parseEnvFile(absEnv);
  const selected = {};
  if (Array.isArray(keys) && keys.length) {
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(parsed, k) && parsed[k] !== "") {
        selected[k] = parsed[k];
      }
    }
  } else {
    Object.assign(selected, parsed);
  }
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v !== undefined) selected[k] = v;
  }
  if (!Object.keys(selected).length) {
    throw new Error(`No matching keys found to sync from ${absEnv}`);
  }
  const res = await setAppEnv(appName, selected, { target, restart });
  return {
    ok: res.ok,
    appName,
    syncedKeys: Object.keys(selected),
    results: res.results,
  };
}

module.exports = {
  CATALOG_PATH,
  VERSION_HISTORY_PATH,
  parseSemver,
  compareSemver,
  bumpSemver,
  resolveAppVersion,
  loadVersionHistory,
  appendVersionHistoryEntry,
  bumpAppVersion,
  loadAppManifest,
  loadCatalog,
  listClusterApps,
  deployCatalogApp,
  appAction,
  setAppEnv,
  syncEnvFileToApp,
};
