#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");
const CATALOG_PATH = path.join(REPO_ROOT, "apps", "catalog.json");

function toPascal(kebab) {
  return kebab
    .split("-")
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join("");
}

function toDisplay(kebab) {
  return kebab
    .split("-")
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join(" ");
}

function buildFiles({ name, displayName, description, port, accent }) {
  const pascal = toPascal(name);
  const icon = name
    .split("-")
    .map((s) => s[0] || "")
    .join("")
    .toUpperCase()
    .slice(0, 2);

  const pkgJson = JSON.stringify(
    {
      name,
      version: "1.0.0",
      private: true,
      description,
      main: "server.js",
      scripts: {
        start: "node server.js",
        test: "node --test test/verify.test.js",
      },
      dependencies: {},
    },
    null,
    2
  ) + "\n";

  const sharedLoader = fs.readFileSync(
    path.join(REPO_ROOT, "shared", "app-kit", "shared-loader.template.js"),
    "utf8"
  );

  const serverJs = `"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { loadShared } = require("./lib/shared-loader");
const appKit = loadShared("app-kit");
const eventBus = loadShared("event-bus");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

function create${pascal}App(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "${port}", 10) || ${port};
  const basePath = appKit.normalizeBasePath(
    opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/${name}"
  );
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\\.local$/i, "");

  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "${name}",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: \`http://127.0.0.1:\${port}\${basePath}/\`,
        capabilities: ["${name}"],
        primaryHost: process.env.MQTT_HOST || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl: opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
        clusterToken: process.env.CLUSTER_TOKEN || "",
        autoDiscover: opts.autoDiscover !== false,
      });

  const handleStatic = appKit.createStaticHandler({
    publicDir: PUBLIC_DIR,
    appDir: __dirname,
    basePath,
    cacheControl: "no-cache",
  });

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", \`http://127.0.0.1:\${port}\`);
      const rawPath = urlObj.pathname;

      if (basePath && (rawPath === "/" || rawPath === basePath)) {
        res.writeHead(302, { Location: \`\${basePath}/\` });
        return res.end();
      }

      const p = appKit.stripBasePath(rawPath, basePath);

      if (p === "/api/health" && req.method === "GET") {
        return appKit.sendJson(res, 200, {
          ok: true,
          app: "${name}",
          version: PKG_VERSION,
          nodeId,
          mqttConnected: Boolean(bus && bus.getSnapshot && bus.getSnapshot().connected),
        }, { req });
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return handleStatic(rawPath, req, res);
      }

      return appKit.sendJson(res, 404, { ok: false, error: "Not found" }, { req });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return appKit.sendJson(res, code, { ok: false, error: err && err.message ? err.message : String(err) }, { req });
    }
  });

  async function start() {
    if (bus && typeof bus.start === "function") bus.start();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return { port: addr ? addr.port : port, basePath };
  }

  async function stop() {
    if (bus && !opts.bus && typeof bus.stop === "function") bus.stop();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, start, stop };
}

if (require.main === module) {
  const app = create${pascal}App();
  app.start().then((info) => {
    console.log(\`[${name}] listening on :\${info.port} (basePath=\${info.basePath || "/"})\`);
  });
}

module.exports = { create${pascal}App };
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <meta name="theme-color" content="#050811" />
  <title>${displayName} · Pocket Cloud</title>
  <link rel="stylesheet" href="./shared-ui/tokens.css" />
  <link rel="stylesheet" href="./shared-ui/motion.css" />
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <header class="app-bar">
    <div class="app-brand">
      <span class="app-badge">${icon}</span>
      <div>
        <h1>${displayName}</h1>
        <p class="app-sub">${description}</p>
      </div>
    </div>
    <a class="pc-btn" href="/">Pocket Cloud &nearr;</a>
  </header>
  <main class="app-main">
    <section class="pc-card app-card">
      <div id="statusLine" class="pc-pill">Connecting&hellip;</div>
    </section>
  </main>
  <script src="./shared-ui/dom.js"></script>
  <script src="./app.js"></script>
</body>
</html>
`;

  const stylesCss = `:root {
  --pc-accent: ${accent};
  --accent: var(--pc-accent);
}

.app-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev);
}

.app-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}

.app-badge {
  width: 38px;
  height: 38px;
  border-radius: 10px;
  display: grid;
  place-items: center;
  font-weight: 800;
  color: #fff;
  background: var(--accent);
}

.app-brand h1 {
  margin: 0;
  font-size: 1.05rem;
}

.app-sub {
  margin: 2px 0 0;
  font-size: 0.78rem;
  color: var(--muted);
}

.app-main {
  max-width: 1120px;
  margin: 20px auto;
  padding: 0 16px;
}

.app-card {
  padding: 18px;
}
`;

  const appJs = `"use strict";

(async function init() {
  const statusEl = document.getElementById("statusLine");
  try {
    const data = await window.PocketUI.apiJson("./api/health");
    statusEl.textContent = "Online · v" + data.version + " (" + data.nodeId + ")";
  } catch (err) {
    statusEl.textContent = "Offline: " + (err && err.message ? err.message : "error");
  }
})();
`;

  const verifyTest = `"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { create${pascal}App } = require("../server");

test("${name} serves health and shared UI tokens", async () => {
  const app = create${pascal}App({ port: 0, disableMqtt: true });
  const info = await app.start();
  try {
    const h = await fetch(\`http://127.0.0.1:\${info.port}/${name}/api/health\`);
    assert.equal(h.status, 200);
    const body = await h.json();
    assert.equal(body.ok, true);
    assert.equal(body.app, "${name}");

    const tok = await fetch(\`http://127.0.0.1:\${info.port}/${name}/shared-ui/tokens.css\`);
    assert.equal(tok.status, 200);
  } finally {
    await app.stop();
  }
});
`;

  const catalogEntry = {
    name,
    displayName,
    description,
    sourceDir: `apps/${name}`,
    includePaths: ["package.json", "server.js", "lib", "public"],
    excludePatterns: ["node_modules", ".git", ".env", "test"],
    sharedLibs: ["event-bus", "app-kit", "ui-kit"],
    command: `"$PREFIX/bin/node" "$HOME/apps/${name}/server.js"`,
    port,
    hostname: `${name}.local`,
    routePrefix: `/${name}`,
    basePath: `/${name}`,
    stripPrefix: false,
    healthPath: `/${name}/api/health`,
    defaultRole: "web",
    npmInstall: false,
    mergeEnv: true,
    generateBuildInfo: false,
    icon,
    color: accent,
    version: "1.0.0",
    defaultEnv: {
      PORT: String(port),
      BASE_PATH: `/${name}`,
      NODE_ENV: "production",
      CLUSTER_AGENT_URL: "http://127.0.0.1:8080",
      MQTT_HOST: process.env.MQTT_HOST || "127.0.0.1",
      MQTT_FALLBACK_HOST: process.env.MQTT_FALLBACK_HOST || "",
      MQTT_PORT: "1883",
    },
  };

  const manifestJson = JSON.stringify(
    {
      name,
      displayName,
      version: "1.0.0",
      description,
      port,
      basePath: `/${name}`,
      routePrefix: `/${name}`,
      healthPath: `/${name}/api/health`,
      entry: "server.js",
      sharedLibs: ["event-bus", "app-kit", "ui-kit"],
    },
    null,
    2
  ) + "\n";

  const readmeMd = `# ${displayName}\n\n${description}\n\n## Run\n\n\`\`\`bash\nnpm start\nnpm test\n\`\`\`\n`;

  return {
    files: {
      "package.json": pkgJson,
      "pocket-cloud-app.json": manifestJson,
      "README.md": readmeMd,
      "server.js": serverJs,
      "lib/shared-loader.js": sharedLoader,
      "public/index.html": indexHtml,
      "public/styles.css": stylesCss,
      "public/app.js": appJs,
      "test/verify.test.js": verifyTest,
    },
    catalogEntry,
  };
}

function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log("Usage: node scripts/scaffold-app.js <app-name> --port <PORT> [--display \"Display\"] [--accent \"#38bdf8\"] [--description \"...\"] [--dry-run]");
    return;
  }

  const name = args[0];
  if (!/^[a-z][a-z0-9-]+$/.test(name)) {
    throw new Error(`Invalid app name '${name}' (must be kebab-case lowercase)`);
  }

  let port = null;
  let displayName = toDisplay(name);
  let accent = "#38bdf8";
  let description = `${displayName} for Pocket Cloud`;
  const dryRun = args.includes("--dry-run");

  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === "--port" && args[i + 1]) port = parseInt(args[++i], 10);
    else if (args[i] === "--display" && args[i + 1]) displayName = args[++i];
    else if (args[i] === "--accent" && args[i + 1]) accent = args[++i];
    else if (args[i] === "--description" && args[i + 1]) description = args[++i];
  }
  if (!port || port < 1024 || port > 65535) {
    throw new Error("A valid --port (1024-65535) is required");
  }

  const appDir = path.join(REPO_ROOT, "apps", name);
  if (fs.existsSync(appDir)) {
    throw new Error(`App directory already exists: apps/${name}`);
  }

  const hasCatalog = fs.existsSync(CATALOG_PATH);
  const catalog = hasCatalog ? JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8")) : { apps: {} };
  if (catalog.apps && catalog.apps[name]) {
    throw new Error(`App '${name}' already exists in apps/catalog.json`);
  }
  const usedPort = Object.values(catalog.apps || {}).find((a) => Number(a.port) === port);
  if (usedPort) {
    throw new Error(`Port ${port} is already assigned to '${usedPort.name}' in apps/catalog.json`);
  }

  const plan = buildFiles({ name, displayName, description, port, accent });
  if (dryRun) {
    console.log(JSON.stringify({ dryRun: true, appDir: `apps/${name}`, files: Object.keys(plan.files), catalogEntry: plan.catalogEntry }, null, 2));
    return;
  }

  for (const [rel, content] of Object.entries(plan.files)) {
    const abs = path.join(appDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  if (hasCatalog) {
    catalog.apps[name] = plan.catalogEntry;
    fs.writeFileSync(CATALOG_PATH, JSON.stringify(catalog, null, 2) + "\n", "utf8");
    console.log(`✅ Scaffolded apps/${name} (port ${port}) and registered in apps/catalog.json`);
  } else {
    console.log(`✅ Scaffolded apps/${name} (port ${port}) with pocket-cloud-app.json`);
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error("ERROR:", err.message);
    process.exit(1);
  }
}

module.exports = { buildFiles };
