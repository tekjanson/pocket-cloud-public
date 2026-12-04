"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const {
  REPO_ROOT,
  getClusterConfig,
  loadInventory,
  filterNodes,
  nodeRequest,
  resolveSshTarget,
  runSshCommand,
  upsertNode,
} = require("./cluster");

function buildPeersJson() {
  const inv = loadInventory();
  const list = (inv.nodes || []).map((n) => ({
    id: n.id,
    platform: n.platform || "android",
    osName: n.osName || n.model || null,
    mdnsHost: n.mdnsHost === undefined ? null : n.mdnsHost,
    lanIp: n.lanIp || null,
    tailscaleIp: n.tailscaleIp || null,
    agentPort: n.agentPort || 8080,
    haEligible:
      n.haEligible !== undefined
        ? Boolean(n.haEligible)
        : (!n.platform || n.platform === "android") && Number(n.agentPort || 8080) === 8080,
    haPriority: n.haPriority !== undefined ? Number(n.haPriority) : 100,
    roles: Array.isArray(n.roles) ? n.roles : [],
    capabilities: Array.isArray(n.capabilities) ? n.capabilities : [],
    agyVersion: n.agyVersion || null,
    model: n.model || null,
    androidVersion: n.androidVersion || null,
  }));
  return JSON.stringify(list, null, 2) + "\n";
}

async function syncPeersFile(node, sshInfo) {
  const peersJson = buildPeersJson();
  if (sshInfo) {
    const r = await runSshCommand(
      sshInfo,
      "mkdir -p ~/.cluster && chmod 700 ~/.cluster && cat > ~/.cluster/peers.json && chmod 600 ~/.cluster/peers.json",
      Buffer.from(peersJson, "utf8"),
      15000
    );
    if (!r.ok) throw new Error(`peers.json sync failed: ${r.stderr}`);
    return;
  }
  await nodeRequest(node, "PUT", "/api/files?path=.cluster/peers.json", {
    content: peersJson,
    mode: "600",
  });
}

function createTarGz(cwd, files = ["."]) {
  return execFileSync("tar", ["-czf", "-", "-C", cwd, ...files], {
    maxBuffer: 50 * 1024 * 1024,
  });
}

function createAgentTarGz(agentDir) {
  const readmePath = path.join(REPO_ROOT, "README.md");
  if (fs.existsSync(readmePath)) {
    return execFileSync("tar", ["-czf", "-", "-C", agentDir, ".", "-C", REPO_ROOT, "README.md"], {
      maxBuffer: 50 * 1024 * 1024,
    });
  }
  return createTarGz(agentDir, ["."]);
}

async function execViaSshOrHttp(node, sshInfo, command, stdinBuf = null, timeoutMs = 60000) {
  if (sshInfo) {
    return await runSshCommand(sshInfo, command, stdinBuf, timeoutMs);
  }
  const res = await nodeRequest(node, "POST", "/api/exec", { command, timeoutMs }, { timeoutMs: timeoutMs + 5000 });
  return {
    ok: res.ok && res.data && res.data.exitCode === 0,
    exitCode: res.data ? res.data.exitCode : 1,
    stdout: res.data ? res.data.stdout || "" : "",
    stderr: res.data ? res.data.stderr || "" : "",
  };
}

async function updateAgentComponent(node, sshInfo, log) {
  const agentDir = path.join(REPO_ROOT, "agent");
  const version = fs.readFileSync(path.join(agentDir, "VERSION"), "utf8").trim();
  const isAndroid = !node.platform || node.platform === "android";
  const isLocalHost = node.transport === "local" || node.id === os.hostname();
  const tarBuf = createAgentTarGz(agentDir);
  const agentPort = node.agentPort || 8080;

  log(`[${node.id}] Updating cluster-agent to v${version} (${tarBuf.length} bytes)...`);

  if (!isAndroid && isLocalHost) {
    const destDir = path.join(os.homedir(), "apps", "cluster-agent");
    fs.mkdirSync(destDir, { recursive: true });
    const agentFiles = fs
      .readdirSync(agentDir, { withFileTypes: true })
      .filter((d) => d.isFile() && (d.name === "VERSION" || d.name === "ui.html" || d.name.endsWith(".js")))
      .map((d) => d.name);
    for (const rel of agentFiles) {
      const src = path.join(agentDir, rel);
      const dst = path.join(destDir, rel);
      const tmp = `${dst}.tmp.${process.pid}`;
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, dst);
      if (rel.endsWith(".js")) {
        execFileSync(process.execPath, ["--check", dst], { stdio: "pipe" });
      }
    }
    const pubSrcDir = path.join(agentDir, "public");
    if (fs.existsSync(pubSrcDir)) {
      const pubDstDir = path.join(destDir, "public");
      fs.mkdirSync(pubDstDir, { recursive: true });
      for (const pf of fs.readdirSync(pubSrcDir)) {
        const src = path.join(pubSrcDir, pf);
        if (!fs.statSync(src).isFile()) continue;
        const dst = path.join(pubDstDir, pf);
        const tmp = `${dst}.tmp.${process.pid}`;
        fs.copyFileSync(src, tmp);
        fs.renameSync(tmp, dst);
        if (pf.endsWith(".js")) {
          execFileSync(process.execPath, ["--check", dst], { stdio: "pipe" });
        }
      }
    }
    const repoReadme = path.join(REPO_ROOT, "README.md");
    if (fs.existsSync(repoReadme)) {
      const dstReadme = path.join(destDir, "README.md");
      const tmpReadme = `${dstReadme}.tmp.${process.pid}`;
      fs.copyFileSync(repoReadme, tmpReadme);
      fs.renameSync(tmpReadme, dstReadme);
    }
    fs.mkdirSync(path.join(os.homedir(), ".cluster"), { recursive: true });
    fs.writeFileSync(path.join(os.homedir(), ".cluster", "peers.json"), buildPeersJson());
    execFileSync("systemctl", ["--user", "restart", "pocket-cloud-agent.service"], { stdio: "pipe" });
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const res = await fetch(`http://127.0.0.1:${agentPort}/api/status`, {
          signal: AbortSignal.timeout(1000),
        });
        if (res.ok) break;
      } catch {
        // wait for systemd-user agent bind
      }
    }
    return { ok: true, version, via: "local:systemd-user" };
  }

  if (sshInfo) {
    if (!isAndroid) {
      await syncPeersFile(node, sshInfo);
      const isMacos = node.platform === "macos" || node.serviceManager === "launchd-user";
      const restartCmd = isMacos
        ? "launchctl unload ~/Library/LaunchAgents/com.pocketcloud.agent.plist >/dev/null 2>&1 || true; launchctl load -w ~/Library/LaunchAgents/com.pocketcloud.agent.plist"
        : "systemctl --user restart pocket-cloud-agent.service";
      const uploadRes = await runSshCommand(
        sshInfo,
        [
          "set -euo pipefail",
          'export PATH="$HOME/.local/bin:/opt/local/bin:/usr/local/bin:$PATH"',
          "rm -rf ~/apps/cluster-agent.staging",
          "mkdir -p ~/apps/cluster-agent.staging ~/apps/cluster-agent ~/.cluster",
          "tar -xzf - -C ~/apps/cluster-agent.staging",
          'for f in ~/apps/cluster-agent.staging/*.js; do node --check "$f"; done',
          "cp -a ~/apps/cluster-agent.staging/. ~/apps/cluster-agent/",
          "rm -rf ~/apps/cluster-agent.staging",
          restartCmd,
          `OK=0; for i in $(seq 1 15); do if curl -sf --max-time 2 "http://127.0.0.1:${agentPort}/health" >/dev/null 2>&1; then OK=1; break; fi; sleep 1; done; test "$OK" -eq 1`,
        ].join(" && "),
        tarBuf,
        60000
      );
      if (!uploadRes.ok) {
        throw new Error(`Remote agent update failed: ${uploadRes.stderr || uploadRes.stdout}`);
      }
      return { ok: true, version, via: isMacos ? "ssh:launchd-user" : "ssh:systemd-user" };
    }

    const runTemplate = fs.readFileSync(path.join(REPO_ROOT, "templates", "runit", "cluster-agent.run"), "utf8");
    const logRunTemplate = fs.readFileSync(path.join(REPO_ROOT, "templates", "runit", "cluster-agent.log.run"), "utf8");
    await syncPeersFile(node, sshInfo);
    const uploadRes = await runSshCommand(
      sshInfo,
      [
        "set -euo pipefail",
        "rm -rf ~/apps/cluster-agent.staging",
        "mkdir -p ~/apps/cluster-agent.staging",
        "tar -xzf - -C ~/apps/cluster-agent.staging",
        'for f in ~/apps/cluster-agent.staging/*.js; do node --check "$f"; done',
      ].join(" && "),
      tarBuf,
      60000
    );
    if (!uploadRes.ok) {
      throw new Error(`Staging/syntax check failed: ${uploadRes.stderr || uploadRes.stdout}`);
    }

    await runSshCommand(
      sshInfo,
      "export PREFIX=/data/data/com.termux/files/usr SVDIR=$PREFIX/var/service; mkdir -p $SVDIR/cluster-agent/log; cat > $SVDIR/cluster-agent/run && chmod +x $SVDIR/cluster-agent/run",
      Buffer.from(runTemplate, "utf8")
    );
    await runSshCommand(
      sshInfo,
      "export PREFIX=/data/data/com.termux/files/usr SVDIR=$PREFIX/var/service; cat > $SVDIR/cluster-agent/log/run && chmod +x $SVDIR/cluster-agent/log/run",
      Buffer.from(logRunTemplate, "utf8")
    );

    const swapScript = `
set -euo pipefail
export PREFIX=/data/data/com.termux/files/usr
export SVDIR="$PREFIX/var/service"
if [ -f ~/apps/cluster-agent/.env ]; then
  cp ~/apps/cluster-agent/.env ~/apps/cluster-agent.staging/.env
  chmod 600 ~/apps/cluster-agent.staging/.env
fi
rm -rf ~/apps/cluster-agent.prev
if [ -d ~/apps/cluster-agent ]; then
  mv ~/apps/cluster-agent ~/apps/cluster-agent.prev
fi
mv ~/apps/cluster-agent.staging ~/apps/cluster-agent
sv restart "$SVDIR/cluster-agent" >/dev/null 2>&1 || sv up "$SVDIR/cluster-agent" >/dev/null 2>&1 || true

OK=0
for i in $(seq 1 15); do
  if curl -sf --max-time 2 "http://127.0.0.1:${agentPort}/health" >/dev/null 2>&1; then
    OK=1
    break
  fi
  sleep 1
done

if [ "$OK" -ne 1 ]; then
  echo "Health check failed after swap; rolling back..." >&2
  if [ -d ~/apps/cluster-agent.prev ]; then
    rm -rf ~/apps/cluster-agent.failed
    mv ~/apps/cluster-agent ~/apps/cluster-agent.failed || true
    mv ~/apps/cluster-agent.prev ~/apps/cluster-agent
    sv restart "$SVDIR/cluster-agent" >/dev/null 2>&1 || true
  fi
  exit 2
fi
echo "health=ok"
`;
    const swapRes = await runSshCommand(sshInfo, swapScript, null, 45000);
    if (!swapRes.ok) {
      throw new Error(`Swap/health failed (rolledBack=${swapRes.exitCode === 2}): ${swapRes.stderr || swapRes.stdout}`);
    }
    return { ok: true, version, via: `ssh:${sshInfo.host}` };
  }

  // HTTP /api/deploy fallback (e.g. if SSH is unavailable, including over BT relay)
  const deployRes = await nodeRequest(
    node,
    "POST",
    "/api/deploy",
    {
      name: "cluster-agent",
      archiveBase64: tarBuf.toString("base64"),
      command: '"$PREFIX/bin/node" "$HOME/apps/cluster-agent/index.js"',
      port: agentPort,
      registerService: true,
    },
    { timeoutMs: 60000 }
  );
  if (!deployRes.ok) {
    throw new Error(`HTTP deploy failed: ${JSON.stringify(deployRes.data)}`);
  }
  return { ok: true, version, via: deployRes.via || "http" };
}

async function updateMdnsComponent(node, sshInfo, log) {
  const isAndroid = !node.platform || node.platform === "android";
  const mdnsDir = path.join(REPO_ROOT, "templates", "mdns-responder");
  const tarBuf = createTarGz(mdnsDir, ["."]);

  log(`[${node.id}] Updating mdns-responder...`);
  if (!sshInfo) throw new Error("SSH unavailable for mdns update");

  const res = await runSshCommand(
    sshInfo,
    [
      "set -euo pipefail",
      'export PATH="$HOME/.local/bin:/opt/local/bin:/usr/local/bin:$PATH"',
      "mkdir -p ~/apps/mdns-responder",
      "tar -xzf - -C ~/apps/mdns-responder",
      "node --check ~/apps/mdns-responder/index.js",
      "if [ ! -d ~/apps/mdns-responder/node_modules/multicast-dns ]; then cd ~/apps/mdns-responder && npm install --omit=dev; fi",
    ].join(" && "),
    tarBuf,
    90000
  );
  if (!res.ok) throw new Error(`mdns update failed: ${res.stderr || res.stdout}`);

  await syncPeersFile(node, sshInfo);

  if (!isAndroid) {
    const isMacos = node.platform === "macos" || node.serviceManager === "launchd-user";
    if (isMacos) {
      throw new Error("mdns component is not supported on macOS via systemd-user");
    }
    const unitTpl = fs.readFileSync(
      path.join(REPO_ROOT, "templates", "systemd", "pocket-cloud-mdns.service"),
      "utf8"
    );
    const whichNode = await runSshCommand(
      sshInfo,
      'export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"; command -v node'
    );
    const remoteNodeBin = (whichNode.stdout || "").trim() || "/usr/bin/node";
    const renderedUnit = unitTpl
      .replace(/__NODE_ID__/g, node.id)
      .replace(/__NODE_BIN__/g, remoteNodeBin);
    const haPrio = node.haPriority !== undefined ? Number(node.haPriority) : 150;
    const haEligVal = node.haEligible === false ? "0" : "1";

    const envRes = await runSshCommand(
      sshInfo,
      `set -euo pipefail
export PATH="$HOME/.local/bin:/opt/local/bin:/usr/local/bin:$PATH"
mkdir -p ~/.cluster ~/.cluster/logs ~/.config/systemd/user ~/apps/mdns-responder
touch ~/.cluster/node.env ~/apps/mdns-responder/.env
(grep -q '^HA_HOSTNAME=' ~/apps/mdns-responder/.env || echo 'HA_HOSTNAME=pocket-cloud.local' >> ~/apps/mdns-responder/.env)
"${remoteNodeBin}" -e '
const fs = require("fs");
const p = require("os").homedir() + "/.cluster/node.env";
let raw = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
const lines = raw.split(/\\r?\\n/).filter(Boolean).filter(l => !/^(HA_ELIGIBLE|HA_PRIORITY)=/.test(l));
lines.push("HA_ELIGIBLE=" + process.argv[1]);
lines.push("HA_PRIORITY=" + process.argv[2]);
const next = lines.join("\\n") + "\\n";
if (next !== raw) {
  fs.writeFileSync(p, next, { mode: 0o600 });
  console.log("CHANGED");
}
' "${haEligVal}" "${haPrio}"`
    );
    if (!envRes.ok) throw new Error(`node.env update failed: ${envRes.stderr || envRes.stdout}`);

    const unitRes = await runSshCommand(
      sshInfo,
      "mkdir -p ~/.config/systemd/user && cat > ~/.config/systemd/user/pocket-cloud-mdns.service",
      Buffer.from(renderedUnit, "utf8")
    );
    if (!unitRes.ok) throw new Error(`mdns unit upload failed: ${unitRes.stderr || unitRes.stdout}`);

    const svcCmd = [
      "set -euo pipefail",
      "systemctl --user daemon-reload",
      "systemctl --user enable pocket-cloud-mdns.service >/dev/null 2>&1 || true",
      "systemctl --user restart pocket-cloud-mdns.service",
      envRes.stdout.includes("CHANGED") ? "systemctl --user restart pocket-cloud-agent.service" : "true",
      'OK=0; for i in $(seq 1 10); do if [ "$(systemctl --user is-active pocket-cloud-mdns.service 2>/dev/null || true)" = "active" ]; then OK=1; break; fi; sleep 0.5; done; test "$OK" -eq 1',
    ].join(" && ");
    const svcRes = await runSshCommand(sshInfo, svcCmd, null, 30000);
    if (!svcRes.ok) throw new Error(`pocket-cloud-mdns.service start failed: ${svcRes.stderr || svcRes.stdout}`);
    return { ok: true, via: "systemd-user" };
  }

  const runTemplate = fs.readFileSync(path.join(REPO_ROOT, "templates", "runit", "mdns-responder.run"), "utf8");
  const logRunTemplate = fs.readFileSync(path.join(REPO_ROOT, "templates", "runit", "mdns-responder.log.run"), "utf8");

  await runSshCommand(
    sshInfo,
    "mkdir -p ~/apps/mdns-responder && touch ~/apps/mdns-responder/.env && (grep -q '^HA_HOSTNAME=' ~/apps/mdns-responder/.env || echo 'HA_HOSTNAME=pocket-cloud.local' >> ~/apps/mdns-responder/.env)"
  );
  await runSshCommand(
    sshInfo,
    "export PREFIX=/data/data/com.termux/files/usr SVDIR=$PREFIX/var/service; mkdir -p $SVDIR/mdns-responder/log; cat > $SVDIR/mdns-responder/run && chmod +x $SVDIR/mdns-responder/run",
    Buffer.from(runTemplate, "utf8")
  );
  await runSshCommand(
    sshInfo,
    "export PREFIX=/data/data/com.termux/files/usr SVDIR=$PREFIX/var/service; cat > $SVDIR/mdns-responder/log/run && chmod +x $SVDIR/mdns-responder/log/run",
    Buffer.from(logRunTemplate, "utf8")
  );
  await runSshCommand(
    sshInfo,
    'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv restart "$SVDIR/mdns-responder" >/dev/null 2>&1 || true'
  );
  return { ok: true };
}

async function updateBootComponent(node, sshInfo, log) {
  const bootScript = fs.readFileSync(path.join(REPO_ROOT, "templates", "boot", "00-server-boot.sh"), "utf8");
  const statusScript = fs.readFileSync(path.join(REPO_ROOT, "templates", "bin", "server-status"), "utf8");

  log(`[${node.id}] Updating 00-server-boot.sh and server-status...`);
  if (sshInfo) {
    const r1 = await runSshCommand(
      sshInfo,
      "mkdir -p ~/.termux/boot ~/bin && cat > ~/.termux/boot/00-server-boot.sh && chmod +x ~/.termux/boot/00-server-boot.sh",
      Buffer.from(bootScript, "utf8")
    );
    if (!r1.ok) throw new Error(`boot script upload failed: ${r1.stderr}`);
    const r2 = await runSshCommand(
      sshInfo,
      "cat > ~/bin/server-status && chmod +x ~/bin/server-status",
      Buffer.from(statusScript, "utf8")
    );
    if (!r2.ok) throw new Error(`server-status upload failed: ${r2.stderr}`);
    return { ok: true };
  }

  await nodeRequest(node, "PUT", "/api/files?path=.termux/boot/00-server-boot.sh", {
    content: bootScript,
    mode: "755",
  });
  await nodeRequest(node, "PUT", "/api/files?path=bin/server-status", {
    content: statusScript,
    mode: "755",
  });
  return { ok: true };
}

function getNewestMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const st = fs.statSync(targetPath);
  if (!st.isDirectory()) return st.mtimeMs;
  let max = st.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const m = getNewestMtimeMs(path.join(targetPath, entry.name));
    if (m > max) max = m;
  }
  return max;
}

function ensureFreshBridgeApk(log) {
  const bridgeDir = path.join(REPO_ROOT, "android-bridge");
  const apkPath = path.join(bridgeDir, "build", "ClusterBridge.apk");
  const buildScript = path.join(bridgeDir, "build.sh");
  const inputs = ["src", "res", "AndroidManifest.xml", "VERSION", "build.sh"];
  const newestSourceMs = inputs.reduce(
    (max, rel) => Math.max(max, getNewestMtimeMs(path.join(bridgeDir, rel))),
    0
  );
  const apkMtimeMs = fs.existsSync(apkPath) ? fs.statSync(apkPath).mtimeMs : 0;
  if (!apkMtimeMs || newestSourceMs > apkMtimeMs) {
    log(`[bridge] Building fresh ClusterBridge.apk...`);
    execFileSync(buildScript, [], { stdio: "pipe" });
  }
  return apkPath;
}

function findWirelessAdbTarget(lanIp) {
  if (!lanIp || lanIp === "unknown") return null;
  try {
    const out = execFileSync("adb", ["devices"], { encoding: "utf8", timeout: 4000 });
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^([^\s]+)\s+device$/);
      if (m && m[1].startsWith(`${lanIp}:`)) {
        return m[1];
      }
    }
  } catch {
    // adb unavailable or no connected device
  }
  try {
    const mdnsOut = execFileSync("adb", ["mdns", "services"], { encoding: "utf8", timeout: 4000 });
    for (const line of mdnsOut.split(/\r?\n/)) {
      if (!line.includes("_adb-tls-connect._tcp")) continue;
      const idx = line.indexOf(`${lanIp}:`);
      if (idx < 0) continue;
      const match = line.slice(idx).match(/^([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+:[0-9]+)/);
      if (!match) continue;
      const target = match[1];
      try {
        const conn = execFileSync("adb", ["connect", target], { encoding: "utf8", timeout: 5000 });
        if (/connected to|already connected/i.test(conn)) {
          return target;
        }
      } catch {
        // ignore failed connect attempt
      }
    }
  } catch {
    // adb mdns discovery unavailable
  }
  return null;
}

function readExpectedBridgeManifest() {
  const bridgeDir = path.join(REPO_ROOT, "android-bridge");
  const expectedVersion = fs.readFileSync(path.join(bridgeDir, "VERSION"), "utf8").trim();
  const manifestXml = fs.readFileSync(path.join(bridgeDir, "AndroidManifest.xml"), "utf8");
  const vcMatch = manifestXml.match(/android:versionCode="(\d+)"/);
  const expectedVersionCode = vcMatch ? parseInt(vcMatch[1], 10) : null;
  return { bridgeDir, expectedVersion, expectedVersionCode };
}

function getOtaManifest() {
  const agentVersion = fs.readFileSync(path.join(REPO_ROOT, "agent", "VERSION"), "utf8").trim();
  const { bridgeDir, expectedVersion, expectedVersionCode } = readExpectedBridgeManifest();
  const apkPath = path.join(bridgeDir, "build", "ClusterBridge.apk");
  let bridgeApkBytes = 0;
  let bridgeSha256 = null;
  if (fs.existsSync(apkPath)) {
    const apkBuf = fs.readFileSync(apkPath);
    bridgeApkBytes = apkBuf.length;
    bridgeSha256 = crypto.createHash("sha256").update(apkBuf).digest("hex");
  }
  return {
    agentVersion,
    bridgeVersion: expectedVersion,
    bridgeVersionCode: expectedVersionCode,
    bridgeApkBytes,
    bridgeSha256,
  };
}

function expandComponents(components) {
  const expanded = [];
  for (const raw of components || []) {
    const c = String(raw || "").trim();
    if (!c) continue;
    if (c === "all") {
      for (const def of ["agent", "mdns", "boot", "watchdog", "bridge"]) {
        if (!expanded.includes(def)) expanded.push(def);
      }
    } else if (!expanded.includes(c)) {
      expanded.push(c);
    }
  }
  return expanded;
}

async function updateBridgeComponent(node, sshInfo, log) {
  const apkPath = ensureFreshBridgeApk(log);
  const { expectedVersion, expectedVersionCode } = readExpectedBridgeManifest();
  const apkBuf = fs.readFileSync(apkPath);
  const sha256 = crypto.createHash("sha256").update(apkBuf).digest("hex");

  let curInfo = null;
  try {
    curInfo = await nodeRequest(node, "GET", "/api/android/info", null, { timeoutMs: 5000 });
  } catch {
    curInfo = null;
  }
  const versionMatches =
    curInfo &&
    curInfo.ok &&
    curInfo.data &&
    curInfo.data.version === expectedVersion &&
    (!expectedVersionCode || Number(curInfo.data.versionCode) === expectedVersionCode);
  if (versionMatches) {
    return {
      ok: true,
      upToDate: true,
      version: expectedVersion,
      versionCode: curInfo.data.versionCode,
      silentSelfUpdateReady: Boolean(curInfo.data.silentSelfUpdateReady),
      isDeviceOwner: Boolean(curInfo.data.isDeviceOwner),
    };
  }

  // Tier 1: Wireless ADB if already connected over Wi-Fi
  const wirelessSerial = findWirelessAdbTarget(node.lanIp);
  if (wirelessSerial) {
    log(`[${node.id}] Upgrading ClusterBridge to v${expectedVersion} via wireless ADB (${wirelessSerial})...`);
    const attempts = [
      ["-s", wirelessSerial, "install", "-r", "-g", "-i", "com.cluster.bridge", apkPath],
      ["-s", wirelessSerial, "install", "-r", "-i", "com.cluster.bridge", apkPath],
      ["-s", wirelessSerial, "install", "-r", "-g", apkPath],
      ["-s", wirelessSerial, "install", "-r", apkPath],
    ];
    for (const args of attempts) {
      try {
        execFileSync("adb", args, { encoding: "utf8", timeout: 30000, stdio: "pipe" });
        try {
          execFileSync(
            "adb",
            ["-s", wirelessSerial, "shell", "cmd", "appops", "set", "com.cluster.bridge", "REQUEST_INSTALL_PACKAGES", "allow"],
            { timeout: 5000, stdio: "pipe" }
          );
        } catch {}
        try {
          execFileSync(
            "adb",
            ["-s", wirelessSerial, "shell", "am", "start-foreground-service", "-n", "com.cluster.bridge/.ClusterBridgeService"],
            { timeout: 5000, stdio: "pipe" }
          );
        } catch {}
        return { ok: true, otaInstalled: true, mode: "wireless_adb", target: wirelessSerial, version: expectedVersion };
      } catch {
        // try next install flag combination or fall through
      }
    }
  }

  // Tier 2: Native ClusterBridge v1.1.0+ OTA self-update endpoint
  log(`[${node.id}] Sending ClusterBridge v${expectedVersion} (${apkBuf.length} bytes) via OTA API...`);
  let otaRes = null;
  try {
    otaRes = await nodeRequest(
      node,
      "POST",
      "/api/android/update/apk",
      {
        apkBase64: apkBuf.toString("base64"),
        sha256,
        packageName: "com.cluster.bridge",
        openSettingsIfDenied: true,
      },
      { timeoutMs: 30000 }
    );
  } catch (err) {
    otaRes = { ok: false, status: 500, data: { error: err.message } };
  }

  if (otaRes && otaRes.ok) {
    const sessionId = otaRes.data && otaRes.data.sessionId;
    let pollLastUpdate = null;
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 1500));
      try {
        const poll = await nodeRequest(node, "GET", "/api/android/info", null, { timeoutMs: 3000 });
        if (
          poll.ok &&
          poll.data &&
          poll.data.version === expectedVersion &&
          (!expectedVersionCode || Number(poll.data.versionCode) === expectedVersionCode)
        ) {
          return {
            ok: true,
            otaInstalled: true,
            mode: "silent_ota",
            version: expectedVersion,
            versionCode: poll.data.versionCode,
            silentSelfUpdateReady: Boolean(poll.data.silentSelfUpdateReady),
            isDeviceOwner: Boolean(poll.data.isDeviceOwner),
          };
        }
        const lu = poll.ok && poll.data && poll.data.lastUpdate;
        if (lu && (!sessionId || lu.sessionId === sessionId)) {
          pollLastUpdate = lu;
          if (lu.status === "failure") break;
        }
      } catch {
        // service may be restarting mid-upgrade
      }
    }
    let lastUpdate = pollLastUpdate;
    try {
      const stRes = await nodeRequest(node, "GET", "/api/android/update/status", null, { timeoutMs: 4000 });
      if (stRes.ok && stRes.data) lastUpdate = stRes.data.lastUpdate || stRes.data;
    } catch {}
    if (lastUpdate && lastUpdate.status === "failure") {
      if (String(lastUpdate.message || "").includes("INSTALL_FAILED_VERIFICATION_FAILURE")) {
        return {
          ok: false,
          otaInstalled: false,
          mode: "verification_failure",
          targetVersion: expectedVersion,
          lastUpdate,
          note: "Google Play Protect rejected the self-signed OTA APK (INSTALL_FAILED_VERIFICATION_FAILURE). Open Play Store -> Profile -> Play Protect -> Settings -> turn OFF 'Scan apps with Play Protect' on this dedicated cluster phone, then re-run cluster-update.",
        };
      }
      if (String(lastUpdate.message || "").includes("INSTALL_FAILED_ABORTED")) {
        return {
          ok: false,
          otaInstalled: false,
          mode: "oem_silent_ota_blocked",
          targetVersion: expectedVersion,
          lastUpdate,
          note: `OEM ROM (e.g., Xiaomi MIUI/HyperOS PKMSImpl.assertCallerAndPackage) blocked silent PackageInstaller self-update (INSTALL_FAILED_ABORTED). Pair Wireless Debugging once with \`./scripts/pair-wireless-adb.sh <ip:port> <code> --node ${node.id}\` so Tier 1 Wireless ADB (\`adb mdns services\` -> \`adb install -r -i com.cluster.bridge\`) handles 0-tap Wi-Fi updates automatically.`,
        };
      }
      return {
        ok: false,
        otaInstalled: false,
        mode: "failure",
        targetVersion: expectedVersion,
        lastUpdate,
        note: lastUpdate.message || "OTA install failed",
      };
    }
    const mode = (lastUpdate && lastUpdate.status) || "pending_user_tap";
    const note =
      mode === "committing"
        ? "OTA install session is still pending on screen — check for either a Google Play Protect scan popup (Play Store -> Profile -> Play Protect -> Settings -> turn OFF 'Scan apps with Play Protect') or a 1-tap Update confirmation."
        : "1-tap Update confirmation triggered on phone screen; after tapping Update once, future updates become 100% silent OTA.";
    return {
      ok: true,
      otaInstalled: false,
      mode,
      targetVersion: expectedVersion,
      lastUpdate,
      note,
    };
  }

  if (otaRes && otaRes.status === 403 && otaRes.data && otaRes.data.reason === "missing_install_permission") {
    return {
      ok: true,
      otaInstalled: false,
      mode: "needs_install_permission",
      targetVersion: expectedVersion,
      detail: otaRes.data,
      note: "Opened 'Install unknown apps' settings for ClusterBridge on phone screen; enable Allow from this source once, then re-run cluster-update.",
    };
  }

  // Tier 3: Zero-USB Legacy Bootstrap for <1.1.0 bridges (HTTP 404 on /update/apk)
  const remoteApk = "/data/data/com.termux/files/home/apps/ClusterBridge.apk";
  log(`[${node.id}] Legacy ClusterBridge detected (HTTP ${otaRes ? otaRes.status : "?"}); pushing APK & launching 1-tap installer over Wi-Fi...`);
  if (sshInfo) {
    const up = await runSshCommand(sshInfo, `mkdir -p ~/apps && cat > "${remoteApk}"`, apkBuf, 60000);
    if (!up.ok) throw new Error(`APK upload failed: ${up.stderr}`);
  } else {
    await nodeRequest(
      node,
      "PUT",
      "/api/files?path=apps/ClusterBridge.apk",
      { content: apkBuf.toString("base64"), encoding: "base64" },
      { timeoutMs: 60000 }
    );
  }

  await execViaSshOrHttp(
    node,
    sshInfo,
    `mkdir -p /sdcard/Download && cp "${remoteApk}" /sdcard/Download/ClusterBridge.apk 2>/dev/null || true`,
    null,
    10000
  ).catch(() => {});

  const openRes = await execViaSshOrHttp(
    node,
    sshInfo,
    `termux-open --content-type application/vnd.android.package-archive "${remoteApk}"`,
    null,
    15000
  );

  return {
    ok: true,
    otaInstalled: false,
    mode: "legacy_bootstrap_prompt",
    targetVersion: expectedVersion,
    stagedAt: remoteApk,
    downloadCopy: "/sdcard/Download/ClusterBridge.apk",
    promptTriggered: Boolean(openRes && openRes.ok),
    note: "Triggered 1-tap on-screen upgrade via termux-open (zero USB). Tap Update on phone and enable Allow from this source in ClusterBridge once; all future updates are automatic silent OTA.",
  };
}

async function updateWatchdogComponent(node, sshInfo, log) {
  const runTemplate = fs.readFileSync(path.join(REPO_ROOT, "templates", "runit", "cluster-watchdog.run"), "utf8");
  const logRunTemplate = fs.readFileSync(path.join(REPO_ROOT, "templates", "runit", "cluster-watchdog.log.run"), "utf8");

  log(`[${node.id}] Updating cluster-watchdog...`);
  if (!sshInfo) throw new Error("SSH unavailable for watchdog update");

  const r1 = await runSshCommand(
    sshInfo,
    "export PREFIX=/data/data/com.termux/files/usr SVDIR=$PREFIX/var/service; mkdir -p $SVDIR/cluster-watchdog/log; rm -f $SVDIR/cluster-watchdog/down; cat > $SVDIR/cluster-watchdog/run && chmod +x $SVDIR/cluster-watchdog/run",
    Buffer.from(runTemplate, "utf8")
  );
  if (!r1.ok) throw new Error(`watchdog run upload failed: ${r1.stderr}`);

  const r2 = await runSshCommand(
    sshInfo,
    "export PREFIX=/data/data/com.termux/files/usr SVDIR=$PREFIX/var/service; cat > $SVDIR/cluster-watchdog/log/run && chmod +x $SVDIR/cluster-watchdog/log/run",
    Buffer.from(logRunTemplate, "utf8")
  );
  if (!r2.ok) throw new Error(`watchdog log/run upload failed: ${r2.stderr}`);

  await runSshCommand(
    sshInfo,
    'export PREFIX=/data/data/com.termux/files/usr SVDIR="$PREFIX/var/service"; sv restart "$SVDIR/cluster-watchdog" >/dev/null 2>&1 || sv up "$SVDIR/cluster-watchdog" >/dev/null 2>&1 || true'
  );
  return { ok: true };
}

async function updateAptComponent(node, sshInfo, log) {
  log(`[${node.id}] Running non-interactive apt-get update && upgrade...`);
  const cmd =
    'export DEBIAN_FRONTEND=noninteractive; apt-get update -y && apt-get upgrade -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confnew"';
  const res = await execViaSshOrHttp(node, sshInfo, cmd, null, 240000);
  if (!res.ok) throw new Error(`apt upgrade failed: ${res.stderr || res.stdout}`);
  return { ok: true };
}

async function updateSingleNode(node, components, log, { bumpedApps = null } = {}) {
  const isAndroid = !node.platform || node.platform === "android";
  const isLocalHost = node.transport === "local" || node.id === os.hostname();
  let sshInfo = null;
  if (!isLocalHost) {
    try {
      sshInfo = await resolveSshTarget(node);
    } catch {
      sshInfo = null;
    }
  }

  const resolvedComponents = expandComponents(components);
  const results = {};
  for (const comp of resolvedComponents) {
    if (!isAndroid && comp === "mdns" && node.haEligible !== true) {
      results[comp] = { skipped: true, reason: `Not HA-eligible on ${node.platform || "non-android"}` };
      continue;
    }
    if (!isAndroid && ["boot", "watchdog", "bridge", "apt"].includes(comp)) {
      results[comp] = { skipped: true, reason: `Not applicable on ${node.platform || "non-android"}` };
      continue;
    }
    if (comp === "agent") {
      results.agent = await updateAgentComponent(node, sshInfo, log);
    } else if (comp === "mdns") {
      results.mdns = await updateMdnsComponent(node, sshInfo, log);
    } else if (comp === "boot") {
      results.boot = await updateBootComponent(node, sshInfo, log);
    } else if (comp === "watchdog") {
      results.watchdog = await updateWatchdogComponent(node, sshInfo, log);
    } else if (comp === "bridge") {
      results.bridge = await updateBridgeComponent(node, sshInfo, log);
    } else if (comp === "apt") {
      results.apt = await updateAptComponent(node, sshInfo, log);
    } else if (comp === "apps") {
      const { loadCatalog, deployCatalogApp } = require("./apps");
      const curStatus = await nodeRequest(node, "GET", "/api/apps", null, { timeoutMs: 4000 }).catch(() => null);
      const installedNames = new Set(
        ((curStatus && curStatus.data && curStatus.data.apps) || []).map((a) => a.name)
      );
      const catalogNames = Object.keys(loadCatalog().apps || {}).filter(
        (n) => !installedNames.size || installedNames.has(n)
      );
      const appResults = {};
      for (const appName of catalogNames) {
        const alreadyBumped = Boolean(bumpedApps && bumpedApps.has(appName));
        appResults[appName] = await deployCatalogApp(appName, {
          target: node.id,
          noBump: alreadyBumped,
          bump: alreadyBumped ? "none" : "patch",
          logger: log,
        });
        if (bumpedApps && !alreadyBumped) bumpedApps.add(appName);
      }
      results.apps = { ok: Object.values(appResults).every((r) => r && r.results && r.results.every((x) => x.ok)), apps: appResults };
    } else {
      throw new Error(`Unknown update component '${comp}'`);
    }
  }

  // Refresh telemetry & record updated inventory metadata
  try {
    const statusRes = await nodeRequest(node, "GET", "/api/status?refresh=1", null, { timeoutMs: 10000 });
    if (statusRes.ok && statusRes.data) {
      upsertNode({
        id: node.id,
        lanIp: statusRes.data.lanIp !== "unknown" ? statusRes.data.lanIp : node.lanIp,
        tailscaleIp: statusRes.data.tailscaleIp || node.tailscaleIp,
        agentVersion: statusRes.data.version,
        deviceOwner: Boolean(statusRes.data.bridge && statusRes.data.bridge.isDeviceOwner),
      });
    }
  } catch {
    // non-fatal
  }

  const nodeOk = Object.values(results).every((r) => !r || r.ok !== false);
  return { nodeId: node.id, ok: nodeOk, components: results };
}

function orderUpdateTargets(targets, localHostname = os.hostname()) {
  const remote = [];
  const local = [];
  for (const node of targets || []) {
    if (node && (node.transport === "local" || node.id === localHostname)) {
      local.push(node);
    } else {
      remote.push(node);
    }
  }
  return [...remote, ...local];
}

async function updateCluster({
  nodeId = "all",
  role = null,
  components = ["agent", "mdns", "boot", "watchdog", "bridge"],
  continueOnError = false,
  logger = () => {},
} = {}) {
  const { clusterToken } = getClusterConfig();
  if (!clusterToken) {
    throw new Error("CLUSTER_TOKEN is not set in .cluster/cluster.env");
  }
  const rawTargets = filterNodes({ nodeId, role });
  if (!rawTargets.length) {
    throw new Error("No matching nodes found in inventory/nodes.json");
  }
  const targets = orderUpdateTargets(rawTargets);

  const expandedComponents = expandComponents(components);
  const bumpedApps = new Set();
  const summary = [];
  let allOk = true;
  for (const node of targets) {
    try {
      const res = await updateSingleNode(node, expandedComponents, logger, { bumpedApps });
      summary.push(res);
      if (!res.ok) {
        allOk = false;
        if (!continueOnError) break;
      }
    } catch (err) {
      allOk = false;
      const fail = { nodeId: node.id, ok: false, error: err.message };
      summary.push(fail);
      logger(`[${node.id}] ERROR: ${err.message}`);
      if (!continueOnError) break;
    }
  }

  return { ok: allOk, results: summary };
}

module.exports = { updateCluster, updateSingleNode, getOtaManifest, orderUpdateTargets };
