"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

/**
 * GUMBridge-inspired Code Bridging Taxonomy:
 * Maps deterministic software cross-boundary contracts onto GUMBridge subtypes & families.
 */
const CODE_BRIDGE_TAXONOMY = Object.freeze([
  {
    id: "route-bridge",
    subtype: "entity-associative",
    family: "entity",
    label: "HTTP Route Bridge",
    description: "Frontend fetch()/UI calls, Android ApiClient, and CLI/MCP requests bridged to backend /api/... route handlers.",
    kgEdgeHint: "BRIDGES_TO",
  },
  {
    id: "mqtt-bridge",
    subtype: "entity-associative",
    family: "entity",
    label: "MQTT / EventBus Bridge",
    description: "Publishers bridged to subscribers across pocketcloud/v1 and zigbee2mqtt topics (+ / # wildcards & template literals).",
    kgEdgeHint: "BRIDGES_TO",
  },
  {
    id: "schema-bridge",
    subtype: "entity-property",
    family: "entity",
    label: "SQLite / Schema Bridge",
    description: "CREATE TABLE definitions bridged to SQL readers/writers referencing the same table.",
    kgEdgeHint: "BRIDGES_TO",
  },
  {
    id: "env-config-bridge",
    subtype: "entity-property",
    family: "entity",
    label: "Env / Config Bridge",
    description: "Shared process.env / os.environ / Docker ENV / systemd configuration keys across modules.",
    kgEdgeHint: "BRIDGES_TO",
  },
  {
    id: "cross-lang-bridge",
    subtype: "entity-resultative",
    family: "entity",
    label: "Cross-Language Script Bridge",
    description: "Node/shell/Docker/systemd orchestration bridged to Python, Bash, or Node script targets.",
    kgEdgeHint: "DERIVED_FROM",
  },
  {
    id: "doc-code-bridge",
    subtype: "comparison-sense",
    family: "comparison",
    label: "Doc / Discourse ↔ Code Bridge",
    description: "AGENTS.md, docs/, skills, references, and GUMBridge discourse docs bridged to files/routes they cite.",
    kgEdgeHint: "ABOUT",
  },
]);

const BRIDGE_TAXONOMY_MAP = new Map(CODE_BRIDGE_TAXONOMY.map((t) => [t.id, t]));

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".cache",
  ".cluster",
  "builds",
  "build",
  "dist",
  "__pycache__",
  ".venv",
  "venv",
  "tmp",
  "coverage",
  "gradle",
  ".gradle",
  "playwright-report",
  "test-results",
  ".worktrees",
  "assets",
  "vendor",
  "res",
]);

const SCAN_ROOTS = [
  "apps",
  "shared",
  "controller",
  "scripts",
  "agent",
  ".agents/skills",
  "android-bridge",
  "android-riddles-diary",
  "firmware",
  "docs",
  "docker",
  "gamepad",
  "kodi",
  "ble-lights",
  "tuya-lights",
  "cloudflare",
  "templates",
];

const EXTRA_REPO_SCAN_ROOTS = ["server", "public", "scripts", "tests", "docs", "shared", "lib", "src"];
const ROOT_FILES = ["AGENTS.md", "package.json", "Makefile", "README.md"];

const MAX_FILE_BYTES = 350 * 1024;
const EXT_TO_LANG = {
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".py": "py",
  ".sh": "sh",
  ".run": "sh",
  ".java": "java",
  ".kt": "kotlin",
  ".c": "c",
  ".cpp": "cpp",
  ".h": "c",
  ".ino": "cpp",
  ".sql": "sql",
  ".md": "md",
  ".json": "json",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".ini": "ini",
  ".xml": "xml",
  ".service": "systemd",
  ".timer": "systemd",
  ".html": "html",
  ".css": "css",
};

const SQL_STOPWORDS = new Set([
  "select", "from", "where", "into", "values", "set", "table", "if", "not", "exists",
  "and", "or", "as", "on", "by", "order", "group", "limit", "offset", "inner", "left",
  "right", "outer", "join", "union", "all", "null", "true", "false", "distinct",
  "count", "sum", "avg", "min", "max", "sqlite_master", "pragma", "json_each",
  "the", "a", "an", "this", "that", "your", "our", "its", "each", "any", "file",
  "text", "data", "code", "json", "node", "edge", "http", "https", "api", "env",
  "src", "dst", "old", "new", "req", "res", "err", "msg", "obj", "arr", "str",
  "id", "key", "val", "url", "uri", "dir", "cwd", "cmd", "arg", "args", "opts",
  "body", "head", "time", "date", "name", "type", "list", "info", "none", "self",
]);

const ENV_STOPWORDS = new Set([
  "PATH", "HOME", "USER", "SHELL", "PWD", "TERM", "LANG", "TMPDIR", "NODE_ENV",
  "PREFIX", "OLDPWD", "LOGNAME", "HOST", "HOSTNAME", "PORT", "EDITOR", "LC_ALL",
  "DEBIAN_FRONTEND", "PYTHONUNBUFFERED", "PIP_NO_CACHE_DIR",
]);

function sha1Short(text) {
  return crypto.createHash("sha1").update(String(text || "")).digest("hex").slice(0, 12);
}

function toPosix(relPath) {
  return String(relPath || "").replace(/\\/g, "/").replace(/^\.\/+/, "");
}

function inferOwnerNodeId(relPath, ownerOverride = null) {
  if (ownerOverride) return ownerOverride;
  const p = toPosix(relPath);
  let m = p.match(/^apps\/([^/]+)\//);
  if (m) return `app:${m[1]}`;
  m = p.match(/^shared\/([^/]+)\//);
  if (m) return `shared_lib:${m[1]}`;
  m = p.match(/^\.agents\/skills\/([^/]+)\//);
  if (m) return `skill:${m[1]}`;
  if (p.startsWith("controller/")) return "repo:controller";
  if (p.startsWith("scripts/")) return "repo:scripts";
  if (p.startsWith("agent/")) return "repo:agent";
  if (p.startsWith("android-bridge/")) return "repo:android-bridge";
  if (p.startsWith("android-riddles-diary/")) return "app:riddles-diary";
  if (p.startsWith("firmware/")) return "repo:firmware";
  if (p.startsWith("docs/")) return "repo:docs";
  if (p.startsWith("docker/")) return "repo:docker";
  if (p.startsWith("gamepad/")) return "app:game-caster";
  if (p.startsWith("kodi/")) return "repo:kodi";
  if (p.startsWith("ble-lights/")) return "repo:ble-lights";
  if (p.startsWith("tuya-lights/")) return "repo:tuya-lights";
  if (p.startsWith("cloudflare/")) return "repo:cloudflare";
  if (p.startsWith("templates/")) return "repo:templates";
  return "repo:root";
}

function inferAppFromPath(relPath, ownerOverride = null) {
  if (ownerOverride && ownerOverride.startsWith("app:")) return ownerOverride.slice(4);
  const p = toPosix(relPath);
  const m = p.match(/^apps\/([^/]+)\//);
  if (m) return m[1];
  if (p.startsWith("android-riddles-diary/")) return "riddles-diary";
  if (p.startsWith("gamepad/")) return "game-caster";
  return null;
}

function detectLanguage(relPath) {
  const base = path.basename(relPath);
  if (base === "Makefile") return "make";
  if (base === "Dockerfile" || base.startsWith("Dockerfile.")) return "docker";
  if (base === "run") return "sh";
  const ext = path.extname(base).toLowerCase();
  return EXT_TO_LANG[ext] || "text";
}

function isProbablyBinary(buf) {
  const n = Math.min(buf.length, 512);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function discoverDefaultExtraRepos(rootDir) {
  const root = path.resolve(rootDir);
  const parent = path.dirname(root);
  const out = [];
  const waymarkDir = path.join(parent, "Waymark");
  if (fs.existsSync(waymarkDir) && fs.existsSync(path.join(waymarkDir, "package.json"))) {
    out.push({ id: "waymark", rootDir: waymarkDir, ownerNodeId: "app:waymark" });
  }
  return out;
}

function walkRepoFiles(rootDir, { scanRoots = SCAN_ROOTS, rootFiles = ROOT_FILES } = {}) {
  const root = path.resolve(rootDir);
  const out = [];

  for (const rf of rootFiles) {
    const abs = path.join(root, rf);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      out.push(toPosix(rf));
    }
  }

  function visit(absDir) {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      if (ent.name.endsWith(".min.js") || ent.name.endsWith(".map")) continue;
      const abs = path.join(absDir, ent.name);
      if (ent.isDirectory()) {
        // Avoid indexing public/vendor third-party blobs
        const relDir = toPosix(path.relative(root, abs));
        if (relDir.endsWith("/public/vendor") || relDir === "public/vendor") continue;
        visit(abs);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        const isSpecial =
          ent.name === "Makefile" ||
          ent.name === "Dockerfile" ||
          ent.name.startsWith("Dockerfile.") ||
          ent.name === "run";
        if (!EXT_TO_LANG[ext] && !isSpecial) continue;
        if (ent.name === "package-lock.json" || ent.name === "pnpm-lock.yaml") continue;
        let st;
        try {
          st = fs.statSync(abs);
        } catch {
          continue;
        }
        if (st.size === 0 || st.size > MAX_FILE_BYTES) continue;
        out.push(toPosix(path.relative(root, abs)));
      }
    }
  }

  for (const sub of scanRoots) {
    const absSub = path.join(root, sub);
    if (fs.existsSync(absSub) && fs.statSync(absSub).isDirectory()) {
      visit(absSub);
    }
  }

  out.sort();
  return out;
}

function normalizeRoutePath(rawRoute) {
  let r = String(rawRoute || "").trim();
  if (!r) return null;
  r = r.replace(/^https?:\/\/[^/]+/i, "");
  r = r.replace(/^\.\//, "");
  r = r.split("?")[0].split("#")[0];
  r = r.replace(/\$\{[^}]+\}/g, ":param");
  if (!r.startsWith("/")) r = `/${r}`;
  if (r.length > 1) r = r.replace(/\/+$/, "");
  const apiIdx = r.indexOf("/api/");
  if (apiIdx < 0 && r !== "/api") return null;
  const appPrefixMatch = apiIdx > 0 ? r.slice(1, apiIdx) : null;
  const route = r.slice(apiIdx);
  if (!/^\/api(?:\/[A-Za-z0-9_.:-]+)*$/.test(route)) return null;
  return { route, appHint: appPrefixMatch && !appPrefixMatch.includes("/") ? appPrefixMatch : null };
}

function routePatternMatches(defRoute, callRoute) {
  if (!defRoute || !callRoute) return false;
  if (defRoute === callRoute) return true;
  if (defRoute.endsWith("/")) return callRoute.startsWith(defRoute);
  const dParts = defRoute.split("/");
  const cParts = callRoute.split("/");
  if (dParts.length !== cParts.length) return false;
  for (let i = 0; i < dParts.length; i++) {
    const dp = dParts[i];
    const cp = cParts[i];
    if (dp === cp) continue;
    if (dp.startsWith(":") || cp.startsWith(":")) continue;
    return false;
  }
  return true;
}

function normalizeMqttTopic(raw) {
  let t = String(raw || "").trim();
  if (!t) return "";
  t = t.replace(/\$\{\s*TOPIC_ROOT\s*\}/g, "pocketcloud/v1");
  t = t.replace(/\$\{[^}]+\}/g, "+");
  t = t.replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");
  return t;
}

function isPlausibleMqttTopic(topic) {
  const t = String(topic || "").trim();
  if (!t || t.length < 3 || t.length > 120) return false;
  if (t.startsWith("/") || t.startsWith("http") || t.includes(" ")) return false;
  if (!t.includes("/")) return false;
  if (/^(api|assets|vendor|shared|apps|scripts|controller|public|lib|node_modules)\//i.test(t)) return false;
  return /^(pocketcloud|pocket-cloud|zigbee2mqtt|homeassistant|frigate|cluster|media|cast|sound|guardian|telemetry|events|mqtt)\/[A-Za-z0-9_+#/.-]+$/.test(t);
}

function matchMqttTopic(pattern, topic) {
  const p = String(pattern || "").trim();
  const t = String(topic || "").trim();
  if (!p || !t) return false;
  if (p === t) return true;
  const pSeg = p.split("/");
  const tSeg = t.split("/");
  for (let i = 0; i < pSeg.length; i++) {
    if (pSeg[i] === "#") return true;
    if (i >= tSeg.length) return false;
    if (pSeg[i] === "+" || tSeg[i] === "+") continue;
    if (pSeg[i] !== tSeg[i]) return false;
  }
  return pSeg.length === tSeg.length;
}

function mqttMatchConfidence(pubTopic, subTopic) {
  if (pubTopic === subTopic) return 0.96;
  if (subTopic.includes("#") || pubTopic.includes("#")) return 0.78;
  return 0.88;
}

function resolveImportTarget(fromFile, spec, knownFileSet, repoPrefix = "") {
  const s = String(spec || "").trim();
  if (!s || s.startsWith("node:")) return null;
  if (!s.startsWith(".") && !s.startsWith("/")) return null;
  const localFrom = repoPrefix && fromFile.startsWith(repoPrefix) ? fromFile.slice(repoPrefix.length) : fromFile;
  const baseDir = path.posix.dirname(toPosix(localFrom));
  const raw = s.startsWith("/") ? s.slice(1) : path.posix.normalize(path.posix.join(baseDir, s));
  const candidates = [
    raw,
    `${raw}.js`,
    `${raw}.mjs`,
    `${raw}.cjs`,
    `${raw}.json`,
    `${raw}/index.js`,
    `${raw}/index.mjs`,
  ];
  for (const cand of candidates) {
    const clean = toPosix(repoPrefix ? `${repoPrefix}${cand}` : cand);
    if (knownFileSet.has(clean)) return clean;
  }
  return null;
}

function resolveSharedLibTarget(libName, knownFileSet) {
  const name = String(libName || "").trim();
  if (!name) return null;
  for (const cand of [`shared/${name}/index.js`, `shared/${name}/server.js`, `shared/${name}.js`]) {
    if (knownFileSet.has(cand)) return cand;
  }
  return null;
}

function resolveScriptTarget(rawTarget, knownFileSet) {
  const cleaned = toPosix(String(rawTarget || "").trim().replace(/^["'`]|["'`]$/g, ""));
  if (!cleaned) return null;
  if (knownFileSet.has(cleaned)) return cleaned;
  for (const prefix of ["scripts/", "apps/", "firmware/", "docker/", "ble-lights/", "gamepad/", "kodi/"]) {
    const idx = cleaned.indexOf(prefix);
    if (idx >= 0) {
      const sub = cleaned.slice(idx);
      if (knownFileSet.has(sub)) return sub;
    }
  }
  return null;
}

function isValidTableName(name) {
  const n = String(name || "").toLowerCase();
  if (!n || n.length < 3 || n.length > 64) return false;
  if (SQL_STOPWORDS.has(n)) return false;
  return /^[a-z][a-z0-9_]+$/.test(n);
}

function lineOfIndex(content, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function snippetAt(lines, lineNum) {
  const row = lines[Math.max(0, Math.min(lines.length - 1, lineNum - 1))] || "";
  return row.trim().slice(0, 140);
}

function extractFileArtifacts(relPath, content, { ownerOverride = null } = {}) {
  const filePath = toPosix(relPath);
  const lang = detectLanguage(filePath);
  const ownerNodeId = inferOwnerNodeId(filePath, ownerOverride);
  const appName = inferAppFromPath(filePath, ownerOverride);
  const lines = String(content || "").split(/\r?\n/);

  const symbols = [];
  const imports = [];
  const javaImports = [];
  const cIncludes = [];
  const routeDefs = [];
  const routeCalls = [];
  const mqttPubs = [];
  const mqttSubs = [];
  const tableDefs = [];
  const tableRefs = [];
  const envRefs = [];
  const scriptSpawns = [];
  const docRefs = [];
  const exportedSet = new Set();

  const seenSym = new Set();
  const addSymbol = (name, kind, line, exported = false) => {
    const clean = String(name || "").trim();
    if (!clean || clean.length < 2 || clean.length > 80) return;
    if (/^(if|for|while|switch|catch|return|else|try|function|class|async|new|def|public|private|protected)$/.test(clean)) return;
    const key = `${kind}:${clean}:${line}`;
    if (seenSym.has(key)) return;
    seenSym.add(key);
    symbols.push({ name: clean, kind, lineStart: line, exported: Boolean(exported) });
  };

  const addMqttPub = (rawTopic, line, evidence) => {
    const t = normalizeMqttTopic(rawTopic);
    if (!isPlausibleMqttTopic(t)) return;
    mqttPubs.push({ topic: t, line, evidence });
  };
  const addMqttSub = (rawTopic, line, evidence) => {
    const t = normalizeMqttTopic(rawTopic);
    if (!isPlausibleMqttTopic(t)) return;
    mqttSubs.push({ topic: t, line, evidence });
  };

  if (lang === "js") {
    const expBlockRe = /module\.exports\s*=\s*\{([\s\S]{0,1600}?)\}/g;
    let em;
    while ((em = expBlockRe.exec(content)) !== null) {
      for (const token of em[1].split(",")) {
        const clean = token.trim().split(":")[0].trim();
        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) exportedSet.add(clean);
      }
    }
    const expPropRe = /(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g;
    while ((em = expPropRe.exec(content)) !== null) exportedSet.add(em[1]);

    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const lineNo = i + 1;
      let m = ln.match(/^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/);
      if (m) addSymbol(m[1], "function", lineNo, ln.includes("export ") || exportedSet.has(m[1]));
      m = ln.match(/^\s*(?:export\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
      if (m) addSymbol(m[1], "class", lineNo, ln.includes("export ") || exportedSet.has(m[1]));
      m = ln.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/);
      if (m) addSymbol(m[1], "function", lineNo, ln.includes("export ") || exportedSet.has(m[1]));
    }

    const reqRe = /(?:require|import)\s*\(\s*["'`]([^"'`]+)["'`]\s*\)|^\s*import\s+[\s\S]{0,120}?\s+from\s+["'`]([^"'`]+)["'`]/gm;
    let rm;
    while ((rm = reqRe.exec(content)) !== null) {
      const spec = rm[1] || rm[2];
      const line = lineOfIndex(content, rm.index);
      imports.push({ kind: "import", spec, line, evidence: snippetAt(lines, line) });
    }
    const lsRe = /loadShared\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g;
    while ((rm = lsRe.exec(content)) !== null) {
      const line = lineOfIndex(content, rm.index);
      imports.push({ kind: "loadShared", spec: rm[1], line, evidence: snippetAt(lines, line) });
    }

    const rDefRe = /(?:(?:p|pathname|route|urlPath)\s*===\s*["'`]([^"'`]*\/api\/[^"'`]*)["'`]|(?:p|pathname|route|urlPath)\.startsWith\(\s*["'`]([^"'`]*\/api\/[^"'`]*)["'`]|\bapp\.(?:get|post|put|patch|delete)\s*\(\s*["'`]([^"'`]*\/api\/[^"'`]*)["'`])/g;
    while ((rm = rDefRe.exec(content)) !== null) {
      const raw = rm[1] || rm[2] || rm[3];
      const norm = normalizeRoutePath(raw);
      if (!norm) continue;
      const line = lineOfIndex(content, rm.index);
      routeDefs.push({
        route: rm[2] && !norm.route.endsWith("/") ? `${norm.route}/` : norm.route,
        raw,
        isPrefix: Boolean(rm[2]),
        appHint: norm.appHint || appName,
        line,
        evidence: snippetAt(lines, line),
      });
    }

    const rCallRe = /(?:fetch|apiFetch|fetchJson|fetchJsonHttp|apiJson|api|request|getJson|postJson)\s*\(\s*["'`]((?:\.?\/)?api\/[^"'`]*|[^"'`]*\/api\/[^"'`]*)["'`]/g;
    while ((rm = rCallRe.exec(content)) !== null) {
      const norm = normalizeRoutePath(rm[1]);
      if (!norm) continue;
      const line = lineOfIndex(content, rm.index);
      routeCalls.push({ route: norm.route, raw: rm[1], appHint: norm.appHint || appName, line, evidence: snippetAt(lines, line) });
    }
    const urlStrRe = /["'`](https?:\/\/(?:127\.0\.0\.1|localhost|pocket-cloud\.local)[^"'`]*\/api\/[^"'`]+)["'`]/g;
    while ((rm = urlStrRe.exec(content)) !== null) {
      const norm = normalizeRoutePath(rm[1]);
      if (!norm) continue;
      const line = lineOfIndex(content, rm.index);
      routeCalls.push({ route: norm.route, raw: rm[1], appHint: norm.appHint || appName, line, evidence: snippetAt(lines, line) });
    }

    // Real Pocket Cloud EventBus & MQTT helpers
    const pubEvtRe = /\.publishEvent\s*\(\s*["'`]([A-Za-z0-9_.:-]+)["'`]/g;
    while ((rm = pubEvtRe.exec(content)) !== null) {
      const line = lineOfIndex(content, rm.index);
      addMqttPub(`pocketcloud/v1/events/${rm[1]}`, line, snippetAt(lines, line));
    }
    const pubStateRe = /\.publishState\s*\(/g;
    if (appName) {
      while ((rm = pubStateRe.exec(content)) !== null) {
        const line = lineOfIndex(content, rm.index);
        addMqttPub(`pocketcloud/v1/apps/${appName}/+/status`, line, snippetAt(lines, line));
      }
    }
    const pubCmdRe = /\.publishCommand\s*\(\s*["'`]([A-Za-z0-9_.-]+)["'`]/g;
    while ((rm = pubCmdRe.exec(content)) !== null) {
      const line = lineOfIndex(content, rm.index);
      addMqttPub(`pocketcloud/v1/cmd/${rm[1]}/+`, line, snippetAt(lines, line));
    }
    const onCmdRe = /\.onCommand\s*\(/g;
    if (appName) {
      while ((rm = onCmdRe.exec(content)) !== null) {
        const line = lineOfIndex(content, rm.index);
        addMqttSub(`pocketcloud/v1/cmd/${appName}/+`, line, snippetAt(lines, line));
      }
    }
    const topicPropRe = /\btopic\s*:\s*["'`]([^"'`]+)["'`]/g;
    while ((rm = topicPropRe.exec(content)) !== null) {
      const line = lineOfIndex(content, rm.index);
      addMqttPub(rm[1], line, snippetAt(lines, line));
    }
    const subArrRe = /subscribeTopics\s*:\s*\[([\s\S]{0,1600}?)\]/g;
    while ((rm = subArrRe.exec(content)) !== null) {
      const strRe = /["'`]([^"'`]+)["'`]/g;
      let sm;
      while ((sm = strRe.exec(rm[1])) !== null) {
        const line = lineOfIndex(content, rm.index);
        addMqttSub(sm[1], line, snippetAt(lines, line));
      }
    }
    const litSubArrRe = /\bsubscribe\s*\(\s*\[([\s\S]{0,1600}?)\]/g;
    while ((rm = litSubArrRe.exec(content)) !== null) {
      const strRe = /["'`]([^"'`]+)["'`]/g;
      let sm;
      while ((sm = strRe.exec(rm[1])) !== null) {
        const line = lineOfIndex(content, rm.index);
        addMqttSub(sm[1], line, snippetAt(lines, line));
      }
    }
    const topicMatchRe = /topic\s*===\s*["'`]((?:zigbee2mqtt|pocketcloud|pocket-cloud)\/[^"'`]+)["'`]/g;
    while ((rm = topicMatchRe.exec(content)) !== null) {
      const line = lineOfIndex(content, rm.index);
      addMqttSub(rm[1], line, snippetAt(lines, line));
    }
    const topicPrefixRe = /topic\.startsWith\(\s*["'`]((?:zigbee2mqtt|pocketcloud|pocket-cloud)\/[^"'`]+)["'`]\s*\)/g;
    while ((rm = topicPrefixRe.exec(content)) !== null) {
      const line = lineOfIndex(content, rm.index);
      const base = rm[1].endsWith("/") ? rm[1] : `${rm[1]}/`;
      addMqttSub(`${base}#`, line, snippetAt(lines, line));
    }

    const spawnRe = /(?:python3?|bash|sh|node)\s+["'`]?((?:\.\/)?(?:scripts|apps|firmware|ble-lights|gamepad|kodi)\/[A-Za-z0-9_./-]+\.(?:py|sh|js|mjs|cjs))|["'`]((?:\.\/)?(?:scripts|apps|firmware|ble-lights)\/[A-Za-z0-9_./-]+\.(?:py|sh))["'`]/g;
    while ((rm = spawnRe.exec(content)) !== null) {
      const line = lineOfIndex(content, rm.index);
      scriptSpawns.push({ target: rm[1] || rm[2], line, evidence: snippetAt(lines, line) });
    }
  } else if (lang === "py") {
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      let m = ln.match(/^\s*def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (m) addSymbol(m[1], "function", i + 1, !m[1].startsWith("_"));
      m = ln.match(/^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
      if (m) addSymbol(m[1], "class", i + 1, !m[1].startsWith("_"));
    }
    const pyEnvRe = /os\.(?:environ\.get|getenv)\s*\(\s*["']([A-Z][A-Z0-9_]{2,})["']/g;
    let pm;
    while ((pm = pyEnvRe.exec(content)) !== null) {
      if (ENV_STOPWORDS.has(pm[1])) continue;
      const line = lineOfIndex(content, pm.index);
      envRefs.push({ key: pm[1], line, evidence: snippetAt(lines, line) });
    }
  } else if (lang === "java" || lang === "kotlin") {
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      let m = ln.match(/^\s*(?:public|private|protected)?\s*(?:static\s+|final\s+|abstract\s+)*(?:class|interface|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
      if (m) addSymbol(m[1], "class", i + 1, ln.includes("public "));
      m = ln.match(/^\s*(?:public|private|protected)\s+(?:static\s+|synchronized\s+|final\s+)*[A-Za-z0-9_<>,\[\]]+\s+([a-z][A-Za-z0-9_]*)\s*\(/);
      if (m) addSymbol(m[1], "method", i + 1, ln.includes("public "));
      m = ln.match(/^\s*import\s+((?:com\.cluster|com\.pocketcloud)\.[A-Za-z0-9_.]+)\s*;/);
      if (m) javaImports.push({ spec: m[1], line: i + 1, evidence: ln.trim().slice(0, 140) });
    }
    const jRouteDefRe = /(?:path|route|uri)\.(?:equals|equalsIgnoreCase|startsWith)\(\s*["']([^"']*\/api\/[^"']*)["']\s*\)|case\s+["']([^"']*\/api\/[^"']*)["']\s*:/g;
    let jm;
    while ((jm = jRouteDefRe.exec(content)) !== null) {
      const norm = normalizeRoutePath(jm[1] || jm[2]);
      if (!norm) continue;
      const line = lineOfIndex(content, jm.index);
      routeDefs.push({ route: norm.route, raw: jm[1] || jm[2], isPrefix: false, appHint: norm.appHint || appName, line, evidence: snippetAt(lines, line) });
    }
    const jRouteCallRe = /["']((?:\/api\/|https?:\/\/[^"']*\/api\/)[A-Za-z0-9_.:/{}-]+)["']/g;
    while ((jm = jRouteCallRe.exec(content)) !== null) {
      const norm = normalizeRoutePath(jm[1]);
      if (!norm) continue;
      const line = lineOfIndex(content, jm.index);
      if (!routeDefs.some((d) => d.line === line)) {
        routeCalls.push({ route: norm.route, raw: jm[1], appHint: norm.appHint || appName, line, evidence: snippetAt(lines, line) });
      }
    }
  } else if (lang === "c" || lang === "cpp") {
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      let m = ln.match(/^\s*(?:class|struct)\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
      if (m) addSymbol(m[1], "class", i + 1, true);
      m = ln.match(/^(?:static\s+|inline\s+)*(?:void|int|bool|char|float|double|String|esp_err_t|uint\d+_t)\s*\*?\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (m) addSymbol(m[1], "function", i + 1, !ln.startsWith("static "));
      m = ln.match(/^\s*#include\s+"([^"]+)"/);
      if (m) cIncludes.push({ spec: m[1], line: i + 1, evidence: ln.trim().slice(0, 140) });
      m = ln.match(/^\s*#define\s+([A-Z][A-Z0-9_]{3,})\b/);
      if (m) addSymbol(m[1], "const", i + 1, true);
    }
    const cRouteRe = /["'](\/api\/[A-Za-z0-9_.:/-]+)["']/g;
    let cm;
    while ((cm = cRouteRe.exec(content)) !== null) {
      const norm = normalizeRoutePath(cm[1]);
      if (!norm) continue;
      const line = lineOfIndex(content, cm.index);
      routeDefs.push({ route: norm.route, raw: cm[1], isPrefix: false, appHint: appName, line, evidence: snippetAt(lines, line) });
    }
  } else if (lang === "sh") {
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const m = ln.match(/^(?:function\s+)?([a-zA-Z_][a-zA-Z0-9_-]*)\s*\(\)\s*\{/);
      if (m) addSymbol(m[1], "function", i + 1, true);
    }
    const shSpawnRe = /(?:python3?|node|bash)\s+["']?(?:\$REPO_ROOT\/|\$ROOT\/|\.\.?\/)?((?:scripts|apps|firmware|ble-lights|gamepad|kodi)\/[A-Za-z0-9_./-]+\.(?:py|sh|js|mjs|cjs))/g;
    let sm;
    while ((sm = shSpawnRe.exec(content)) !== null) {
      const line = lineOfIndex(content, sm.index);
      scriptSpawns.push({ target: sm[1], line, evidence: snippetAt(lines, line) });
    }
  } else if (lang === "docker" || lang === "systemd" || lang === "yaml" || lang === "toml" || lang === "ini") {
    const envAssignRe = /(?:^\s*ENV\s+([A-Z][A-Z0-9_]{2,})|^\s*Environment=["']?([A-Z][A-Z0-9_]{2,})=|\$\{([A-Z][A-Z0-9_]{2,})\})/gm;
    let dm;
    while ((dm = envAssignRe.exec(content)) !== null) {
      const k = dm[1] || dm[2] || dm[3];
      if (!k || ENV_STOPWORDS.has(k)) continue;
      const line = lineOfIndex(content, dm.index);
      envRefs.push({ key: k, line, evidence: snippetAt(lines, line) });
    }
    const dSpawnRe = /(?:python3?|node|bash)\s+["']?((?:\.\/)?(?:scripts|apps|docker|firmware)\/[A-Za-z0-9_./-]+\.(?:py|sh|js|mjs|cjs))/g;
    while ((dm = dSpawnRe.exec(content)) !== null) {
      const line = lineOfIndex(content, dm.index);
      scriptSpawns.push({ target: dm[1], line, evidence: snippetAt(lines, line) });
    }
  }

  // Shared across code languages: MQTT publish/subscribe literals/templates, SQL tables, env vars
  if (["js", "py", "sh", "c", "cpp", "java", "kotlin", "sql"].includes(lang)) {
    const pubRe = /(?:\brawPublish|\bpublish)\s*\(\s*["'`]([^"'`]+)["'`]/g;
    let m;
    while ((m = pubRe.exec(content)) !== null) {
      const line = lineOfIndex(content, m.index);
      addMqttPub(m[1], line, snippetAt(lines, line));
    }
    const subRe = /\bsubscribe\s*\(\s*["'`]([^"'`]+)["'`]/g;
    while ((m = subRe.exec(content)) !== null) {
      const line = lineOfIndex(content, m.index);
      addMqttSub(m[1], line, snippetAt(lines, line));
    }

    const tDefRe = /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/gi;
    while ((m = tDefRe.exec(content)) !== null) {
      const tbl = m[1].toLowerCase();
      if (!isValidTableName(tbl)) continue;
      const line = lineOfIndex(content, m.index);
      tableDefs.push({ table: tbl, line, evidence: snippetAt(lines, line) });
    }
    const isSqlFile = lang === "sql" || /sqlite|CREATE\s+TABLE|SELECT\s+|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM/i.test(content);
    if (isSqlFile) {
      const tRefRe = /\b(?:FROM|INTO|UPDATE|JOIN)\s+([a-z][a-z0-9_]{2,})\b/g;
      while ((m = tRefRe.exec(content)) !== null) {
        const tbl = m[1].toLowerCase();
        if (!isValidTableName(tbl)) continue;
        const line = lineOfIndex(content, m.index);
        tableRefs.push({ table: tbl, line, evidence: snippetAt(lines, line) });
      }
    }

    if (lang === "js") {
      const envRe = /process\.env\.([A-Z][A-Z0-9_]{2,})/g;
      while ((m = envRe.exec(content)) !== null) {
        if (ENV_STOPWORDS.has(m[1])) continue;
        const line = lineOfIndex(content, m.index);
        envRefs.push({ key: m[1], line, evidence: snippetAt(lines, line) });
      }
    }
  }

  // Markdown docs: cited file paths & /api/ routes
  if (lang === "md") {
    const fileRefRe = /`?((?:\.\/)?(?:apps|shared|controller|scripts|agent|android-bridge|android-riddles-diary|firmware|docs|docker|gamepad|kodi|ble-lights|tuya-lights|cloudflare|templates|\.agents\/skills)\/[A-Za-z0-9_./-]+\.(?:js|mjs|cjs|py|sh|java|cpp|c|h|sql|md|json|css|html|yml|yaml|toml|ini))`?/g;
    let dm;
    while ((dm = fileRefRe.exec(content)) !== null) {
      const ref = toPosix(dm[1]);
      const line = lineOfIndex(content, dm.index);
      docRefs.push({ kind: "file", target: ref, line, evidence: snippetAt(lines, line) });
    }
    const mdRouteRe = /`(\/api\/[A-Za-z0-9_.:/-]+)`/g;
    while ((dm = mdRouteRe.exec(content)) !== null) {
      const norm = normalizeRoutePath(dm[1]);
      if (!norm) continue;
      const line = lineOfIndex(content, dm.index);
      docRefs.push({ kind: "route", target: norm.route, line, evidence: snippetAt(lines, line) });
    }
  }

  return {
    file: {
      filePath,
      ownerNodeId,
      lang,
      sizeBytes: Buffer.byteLength(content, "utf8"),
      lineCount: lines.length,
      contentHash: sha1Short(content),
      summary: symbols.length
        ? `${symbols.length} symbol(s): ${symbols.slice(0, 5).map((s) => s.name).join(", ")}`
        : `${lang} module (${lines.length} lines)`,
    },
    symbols,
    imports,
    javaImports,
    cIncludes,
    routeDefs,
    routeCalls,
    mqttPubs,
    mqttSubs,
    tableDefs,
    tableRefs,
    envRefs,
    scriptSpawns,
    docRefs,
  };
}

function auditCodeContracts({
  rootDir = null,
  indexed = null,
  knownFileSet = null,
  routeDefsList = [],
  routeCallsList = [],
  mqttPubsList = [],
  mqttSubsList = [],
  tableDefsMap = null,
  tableRefsList = [],
  docRefsList = [],
} = {}) {
  let _known = knownFileSet;
  let _rDefs = routeDefsList;
  let _rCalls = routeCallsList;
  let _mPubs = mqttPubsList;
  let _mSubs = mqttSubsList;
  let _tDefs = tableDefsMap;
  let _tRefs = tableRefsList;
  let _dRefs = docRefsList;

  // Allow standalone invocation with { rootDir } or { indexed }
  if (!_known) {
    const src = indexed || (rootDir ? indexCodebase({ rootDir }) : null);
    if (src && src.contractAudit) return src.contractAudit;
    return {
      auditedAt: new Date().toISOString(),
      totalFindings: 0,
      countsByKind: {
        "stale-doc-ref": 0,
        "orphan-route-call": 0,
        "orphan-mqtt-pub": 0,
        "unreferenced-schema-table": 0,
      },
      findings: [],
    };
  }

  const findings = [];
  const seenFinding = new Set();
  const pushFinding = (kind, severity, contractKey, filePath, line, message, evidence = "") => {
    const key = `${kind}|${contractKey}|${filePath}`;
    if (seenFinding.has(key)) return;
    seenFinding.add(key);
    findings.push({
      kind,
      severity,
      contractKey: String(contractKey || ""),
      filePath,
      line: Number(line) || 1,
      message: String(message || "").slice(0, 220),
      evidence: String(evidence || "").slice(0, 140),
    });
  };

  // 1. Stale doc references (markdown cites a repo file path that does not exist in indexed set)
  for (const dr of _dRefs) {
    if (dr.kind !== "file") continue;
    const target = toPosix(dr.target);
    if (/[<>*{}\[\]$]/.test(target) || target.includes("example") || target.includes("my-app") || target.includes("<name>")) continue;
    if (rootDir && fs.existsSync(path.join(rootDir, target))) continue;
    if (!_known.has(target)) {
      pushFinding(
        "stale-doc-ref",
        "warn",
        target,
        dr.filePath,
        dr.line,
        `Doc cites missing path '${target}'`,
        dr.evidence
      );
    }
  }

  // 2. Orphan route calls (calls a literal /api/... route with no matching backend routeDef)
  for (const rc of _rCalls) {
    if (!rc.route || rc.route.length < 6) continue;
    if (/[<>*{}\[\]$:]/.test(rc.route) || rc.route.endsWith("/")) continue;
    if (/\/test\/|\.test\.|\.spec\.|verify\.test/.test(rc.filePath)) continue;
    if (rc.route.includes("example") || rc.route.includes("demo")) continue;
    const matched = _rDefs.some((rd) => routePatternMatches(rd.route, rc.route));
    if (!matched) {
      pushFinding(
        "orphan-route-call",
        "info",
        rc.route,
        rc.filePath,
        rc.line,
        `Calls route '${rc.route}' with no matched backend handler`,
        rc.evidence
      );
    }
  }

  // 3. Orphan MQTT publishes (publishes literal internal topic with no matching subscriber anywhere in repo)
  for (const pub of _mPubs) {
    if (!pub.topic || !isPlausibleMqttTopic(pub.topic)) continue;
    if (/\/test\/|\.test\.|\.spec\./.test(pub.filePath)) continue;
    if (!pub.topic.startsWith("pocketcloud/")) continue;
    const matched = _mSubs.some((sub) => matchMqttTopic(sub.topic, pub.topic) || matchMqttTopic(pub.topic, sub.topic));
    if (!matched) {
      pushFinding(
        "orphan-mqtt-pub",
        "warn",
        pub.topic,
        pub.filePath,
        pub.line,
        `Publishes internal topic '${pub.topic}' with no in-repo subscriber`,
        pub.evidence
      );
    }
  }

  // 4. Unreferenced SQLite schema tables (CREATE TABLE defined in repo, never queried anywhere)
  if (_tDefs && typeof _tDefs.entries === "function") {
    for (const [tbl, defs] of _tDefs.entries()) {
      if (!tbl || tbl.endsWith("_fts") || tbl.includes("_fts_")) continue;
      if (defs.some((d) => /\/test\/|\.test\.|\.spec\./.test(d.filePath))) continue;
      const hasAnyRef = _tRefs.some((tr) => tr.table === tbl);
      if (!hasAnyRef) {
        const d0 = defs[0];
        pushFinding(
          "unreferenced-schema-table",
          "info",
          tbl,
          d0.filePath,
          d0.line,
          `SQLite table '${tbl}' has CREATE TABLE with no detected SELECT/INSERT/UPDATE/JOIN`,
          d0.evidence
        );
      }
    }
  }

  const countsByKind = {
    "stale-doc-ref": 0,
    "orphan-route-call": 0,
    "orphan-mqtt-pub": 0,
    "unreferenced-schema-table": 0,
  };
  for (const f of findings) {
    countsByKind[f.kind] = (countsByKind[f.kind] || 0) + 1;
  }

  const sorted = findings.sort((a, b) => {
    const sev = { warn: 0, info: 1 };
    return (sev[a.severity] ?? 2) - (sev[b.severity] ?? 2) || a.kind.localeCompare(b.kind) || a.filePath.localeCompare(b.filePath);
  });

  return {
    auditedAt: new Date().toISOString(),
    totalFindings: findings.length,
    countsByKind,
    findings: sorted.slice(0, 250),
  };
}

function indexCodebase({ rootDir, discourseStore = null, gitHead = null, extraRepos = undefined } = {}) {
  const startedAt = Date.now();
  const root = path.resolve(rootDir || process.cwd());
  const repos = Array.isArray(extraRepos) ? extraRepos : discoverDefaultExtraRepos(root);

  const fileEntries = [];
  for (const rel of walkRepoFiles(root)) {
    fileEntries.push({ abs: path.join(root, rel), rel, repoPrefix: "", ownerOverride: null });
  }
  for (const er of repos) {
    if (!er || !er.rootDir || !fs.existsSync(er.rootDir)) continue;
    const prefix = `${toPosix(er.id || path.basename(er.rootDir))}/`;
    const erFiles = walkRepoFiles(er.rootDir, {
      scanRoots: er.scanRoots || EXTRA_REPO_SCAN_ROOTS,
      rootFiles: er.rootFiles || ["package.json", "README.md", "AGENTS.md"],
    });
    for (const rel of erFiles) {
      fileEntries.push({
        abs: path.join(er.rootDir, rel),
        rel: `${prefix}${rel}`,
        repoPrefix: prefix,
        ownerOverride: er.ownerNodeId || `repo:${er.id}`,
      });
    }
  }

  const knownFileSet = new Set(fileEntries.map((e) => e.rel));
  const javaClassToFile = new Map();
  const headerBaseToFile = new Map();
  for (const e of fileEntries) {
    if (e.rel.endsWith(".java")) {
      javaClassToFile.set(path.posix.basename(e.rel, ".java"), e.rel);
    } else if (e.rel.endsWith(".h")) {
      headerBaseToFile.set(path.posix.basename(e.rel), e.rel);
    }
  }

  const files = [];
  const symbols = [];
  const refs = [];
  const bridges = [];
  const seenRefIds = new Set();
  const seenBridgeIds = new Set();

  const addRef = (fromFile, toFile, refKind, spec, lineStart, evidence) => {
    if (!fromFile || !toFile || fromFile === toFile) return;
    const id = `ref:${sha1Short(`${fromFile}|${toFile}|${refKind}|${spec}`)}`;
    if (seenRefIds.has(id)) return;
    seenRefIds.add(id);
    refs.push({
      id,
      fromFile,
      toFile,
      refKind,
      spec: String(spec || ""),
      lineStart: Number(lineStart) || 1,
      evidence: String(evidence || "").slice(0, 120),
    });
  };

  const ownerByFile = new Map();
  const addBridge = ({
    bridgeKind,
    contractKey,
    fromFile,
    toFile,
    fromLine = 1,
    toLine = 1,
    confidence = 0.85,
    rationale = "",
    evidence = "",
    fromOwner = null,
    toOwner = null,
  }) => {
    if (!fromFile || !toFile || fromFile === toFile) return;
    const tax = BRIDGE_TAXONOMY_MAP.get(bridgeKind) || CODE_BRIDGE_TAXONOMY[0];
    const id = `cb:${sha1Short(`${bridgeKind}|${contractKey}|${fromFile}|${toFile}`)}`;
    if (seenBridgeIds.has(id)) return;
    seenBridgeIds.add(id);
    bridges.push({
      id,
      bridgeKind,
      subtype: tax.subtype,
      family: tax.family,
      kgEdgeHint: tax.kgEdgeHint,
      contractKey: String(contractKey || ""),
      fromFile,
      toFile,
      fromOwner: fromOwner || ownerByFile.get(fromFile) || inferOwnerNodeId(fromFile),
      toOwner: toOwner || ownerByFile.get(toFile) || inferOwnerNodeId(toFile),
      fromLine: Number(fromLine) || 1,
      toLine: Number(toLine) || 1,
      confidence: Number(confidence) || 0.8,
      rationale: String(rationale || "").slice(0, 200),
      evidence: String(evidence || "").slice(0, 140),
    });
  };

  const routeDefsList = [];
  const routeCallsList = [];
  const mqttPubsList = [];
  const mqttSubsList = [];
  const tableDefsMap = new Map();
  const tableRefsList = [];
  const envMap = new Map();
  const scriptSpawnsList = [];
  const docRefsList = [];

  for (const entry of fileEntries) {
    let buf;
    try {
      buf = fs.readFileSync(entry.abs);
    } catch {
      continue;
    }
    if (isProbablyBinary(buf)) continue;
    const content = buf.toString("utf8");
    const art = extractFileArtifacts(entry.rel, content, { ownerOverride: entry.ownerOverride });
    ownerByFile.set(entry.rel, art.file.ownerNodeId);
    files.push(art.file);

    for (const sym of art.symbols) {
      symbols.push({
        id: `sym:${sha1Short(`${entry.rel}|${sym.kind}|${sym.name}|${sym.lineStart}`)}`,
        filePath: entry.rel,
        ownerNodeId: art.file.ownerNodeId,
        name: sym.name,
        kind: sym.kind,
        lineStart: sym.lineStart,
        exported: sym.exported,
      });
    }

    for (const imp of art.imports) {
      const target =
        imp.kind === "loadShared"
          ? resolveSharedLibTarget(imp.spec, knownFileSet)
          : resolveImportTarget(entry.rel, imp.spec, knownFileSet, entry.repoPrefix);
      if (target) addRef(entry.rel, target, imp.kind, imp.spec, imp.line, imp.evidence);
    }
    for (const ji of art.javaImports) {
      const cls = ji.spec.split(".").pop();
      const target = javaClassToFile.get(cls);
      if (target) addRef(entry.rel, target, "java-import", ji.spec, ji.line, ji.evidence);
    }
    for (const ci of art.cIncludes) {
      const target = headerBaseToFile.get(path.posix.basename(ci.spec));
      if (target) addRef(entry.rel, target, "c-include", ci.spec, ci.line, ci.evidence);
    }

    for (const rd of art.routeDefs) routeDefsList.push({ filePath: entry.rel, ...rd });
    for (const rc of art.routeCalls) routeCallsList.push({ filePath: entry.rel, ...rc });
    for (const mp of art.mqttPubs) mqttPubsList.push({ filePath: entry.rel, ...mp });
    for (const ms of art.mqttSubs) mqttSubsList.push({ filePath: entry.rel, ...ms });

    for (const td of art.tableDefs) {
      if (!tableDefsMap.has(td.table)) tableDefsMap.set(td.table, []);
      tableDefsMap.get(td.table).push({ filePath: entry.rel, line: td.line, evidence: td.evidence });
    }
    for (const tr of art.tableRefs) tableRefsList.push({ filePath: entry.rel, ...tr });

    for (const ev of art.envRefs) {
      if (!envMap.has(ev.key)) envMap.set(ev.key, []);
      const arr = envMap.get(ev.key);
      if (!arr.some((x) => x.filePath === entry.rel)) {
        arr.push({ filePath: entry.rel, line: ev.line, evidence: ev.evidence });
      }
    }

    for (const sp of art.scriptSpawns) scriptSpawnsList.push({ filePath: entry.rel, ...sp });
    for (const dr of art.docRefs) docRefsList.push({ filePath: entry.rel, ...dr });
  }

  // Phase 2a: HTTP route bridges
  const routeDefsByApp = new Map();
  for (const rd of routeDefsList) {
    const key = rd.appHint || "_global";
    if (!routeDefsByApp.has(key)) routeDefsByApp.set(key, []);
    routeDefsByApp.get(key).push(rd);
  }
  for (const rc of routeCallsList) {
    const preferredPool = rc.appHint && routeDefsByApp.has(rc.appHint) ? routeDefsByApp.get(rc.appHint) : routeDefsList;
    let matched = 0;
    for (const rd of preferredPool) {
      if (routePatternMatches(rd.route, rc.route)) {
        addBridge({
          bridgeKind: "route-bridge",
          contractKey: rc.route,
          fromFile: rc.filePath,
          toFile: rd.filePath,
          fromLine: rc.line,
          toLine: rd.line,
          confidence: rc.appHint && rc.appHint === rd.appHint ? 0.94 : 0.78,
          rationale: `Calls HTTP endpoint ${rc.route} handled in ${rd.filePath}`,
          evidence: rc.evidence,
        });
        matched++;
        if (matched >= 4) break;
      }
    }
    if (matched === 0 && preferredPool !== routeDefsList) {
      for (const rd of routeDefsList) {
        if (routePatternMatches(rd.route, rc.route)) {
          addBridge({
            bridgeKind: "route-bridge",
            contractKey: rc.route,
            fromFile: rc.filePath,
            toFile: rd.filePath,
            fromLine: rc.line,
            toLine: rd.line,
            confidence: 0.75,
            rationale: `Cross-app HTTP call ${rc.route} handled in ${rd.filePath}`,
            evidence: rc.evidence,
          });
          matched++;
          if (matched >= 3) break;
        }
      }
    }
  }

  // Phase 2b: Real MQTT / EventBus topic bridges (ranked by specificity)
  for (const pub of mqttPubsList) {
    const cands = [];
    for (const sub of mqttSubsList) {
      if (pub.filePath === sub.filePath) continue;
      if (matchMqttTopic(sub.topic, pub.topic) || matchMqttTopic(pub.topic, sub.topic)) {
        cands.push({ sub, conf: mqttMatchConfidence(pub.topic, sub.topic) });
      }
    }
    cands.sort((a, b) => b.conf - a.conf);
    for (const c of cands.slice(0, 8)) {
      addBridge({
        bridgeKind: "mqtt-bridge",
        contractKey: pub.topic,
        fromFile: pub.filePath,
        toFile: c.sub.filePath,
        fromLine: pub.line,
        toLine: c.sub.line,
        confidence: c.conf,
        rationale: `Publishes MQTT/Bus '${pub.topic}' matched by subscriber '${c.sub.topic}'`,
        evidence: pub.evidence,
      });
    }
  }

  // Phase 2c: SQLite schema bridges
  for (const tr of tableRefsList) {
    const defs = tableDefsMap.get(tr.table);
    if (!defs) continue;
    for (const td of defs) {
      if (td.filePath === tr.filePath) continue;
      addBridge({
        bridgeKind: "schema-bridge",
        contractKey: tr.table,
        fromFile: tr.filePath,
        toFile: td.filePath,
        fromLine: tr.line,
        toLine: td.line,
        confidence: 0.9,
        rationale: `Queries SQLite table '${tr.table}' defined in ${td.filePath}`,
        evidence: tr.evidence,
      });
    }
  }

  // Phase 2d: Env / config bridges
  for (const [envKey, entries] of envMap.entries()) {
    if (entries.length < 2 || entries.length > 16) continue;
    const anchor = entries[0];
    for (let i = 1; i < entries.length; i++) {
      addBridge({
        bridgeKind: "env-config-bridge",
        contractKey: envKey,
        fromFile: entries[i].filePath,
        toFile: anchor.filePath,
        fromLine: entries[i].line,
        toLine: anchor.line,
        confidence: 0.72,
        rationale: `Shares env config key ${envKey}`,
        evidence: entries[i].evidence,
      });
    }
  }

  // Phase 2e: Cross-language script spawns
  for (const sp of scriptSpawnsList) {
    const target = resolveScriptTarget(sp.target, knownFileSet);
    if (!target) continue;
    addBridge({
      bridgeKind: "cross-lang-bridge",
      contractKey: target,
      fromFile: sp.filePath,
      toFile: target,
      fromLine: sp.line,
      toLine: 1,
      confidence: 0.95,
      rationale: `Invokes script ${target}`,
      evidence: sp.evidence,
    });
  }

  // Phase 2f: Doc / Skill / Discourse -> Code bridges
  for (const dr of docRefsList) {
    if (dr.kind === "file") {
      if (knownFileSet.has(dr.target)) {
        addBridge({
          bridgeKind: "doc-code-bridge",
          contractKey: dr.target,
          fromFile: dr.filePath,
          toFile: dr.target,
          fromLine: dr.line,
          toLine: 1,
          confidence: 0.92,
          rationale: `Document references ${dr.target}`,
          evidence: dr.evidence,
        });
      }
    } else if (dr.kind === "route") {
      let matched = 0;
      for (const rd of routeDefsList) {
        if (routePatternMatches(rd.route, dr.target)) {
          addBridge({
            bridgeKind: "doc-code-bridge",
            contractKey: dr.target,
            fromFile: dr.filePath,
            toFile: rd.filePath,
            fromLine: dr.line,
            toLine: rd.line,
            confidence: 0.85,
            rationale: `Document cites route ${dr.target} handled in ${rd.filePath}`,
            evidence: dr.evidence,
          });
          matched++;
          if (matched >= 3) break;
        }
      }
    }
  }

  if (discourseStore && typeof discourseStore.listDocs === "function") {
    try {
      const docs = discourseStore.listDocs({ limit: 500, excludeVault: true }) || [];
      for (const d of docs) {
        const full = typeof discourseStore.getDoc === "function" ? discourseStore.getDoc(d.docId) : null;
        const text = String((full && (full.rawText || full.decontextualizedText)) || d.title || "");
        if (!text) continue;
        const docRefKey = `discourse:${d.docId}`;
        const mRe = /(?:apps|shared|controller|scripts|android-bridge|firmware|docs)\/[A-Za-z0-9_./-]+\.(?:js|mjs|cjs|py|sh|java|cpp|h|md)/g;
        let mm;
        let count = 0;
        while ((mm = mRe.exec(text)) !== null && count < 8) {
          const fp = toPosix(mm[0]);
          if (knownFileSet.has(fp)) {
            addBridge({
              bridgeKind: "doc-code-bridge",
              contractKey: fp,
              fromFile: docRefKey,
              toFile: fp,
              fromOwner: `discourse_doc:${d.docId}`,
              toOwner: ownerByFile.get(fp) || inferOwnerNodeId(fp),
              fromLine: 1,
              toLine: 1,
              confidence: 0.82,
              rationale: `Discourse doc '${d.title || d.docId}' mentions ${fp}`,
              evidence: text.slice(Math.max(0, mm.index - 40), mm.index + fp.length + 40).replace(/\s+/g, " ").trim(),
            });
            count++;
          }
        }
      }
    } catch {}
  }

  const bridgeCountsByKind = {};
  for (const b of bridges) {
    bridgeCountsByKind[b.bridgeKind] = (bridgeCountsByKind[b.bridgeKind] || 0) + 1;
  }

  const contractAudit = auditCodeContracts({
    rootDir: root,
    knownFileSet,
    routeDefsList,
    routeCallsList,
    mqttPubsList,
    mqttSubsList,
    tableDefsMap,
    tableRefsList,
    docRefsList,
  });

  return {
    meta: {
      indexedAt: new Date().toISOString(),
      rootDir: root,
      extraRepos: repos.map((r) => ({ id: r.id, ownerNodeId: r.ownerNodeId, rootDir: r.rootDir })),
      gitHead: gitHead || null,
      durationMs: Date.now() - startedAt,
      fileCount: files.length,
      symbolCount: symbols.length,
      refCount: refs.length,
      bridgeCount: bridges.length,
      bridgeCountsByKind,
    },
    files,
    symbols,
    refs,
    bridges,
    contractAudit,
  };
}

module.exports = {
  CODE_BRIDGE_TAXONOMY,
  SCAN_ROOTS,
  discoverDefaultExtraRepos,
  inferOwnerNodeId,
  normalizeRoutePath,
  routePatternMatches,
  normalizeMqttTopic,
  isPlausibleMqttTopic,
  matchMqttTopic,
  walkRepoFiles,
  extractFileArtifacts,
  auditCodeContracts,
  indexCodebase,
};
