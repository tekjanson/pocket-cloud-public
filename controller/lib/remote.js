"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { createRemoteAuth, createGoogleOAuthStore } = require("../../agent/remote-auth");
const { getSafeLightTargets } = require("../../agent/google-smarthome");
const { DEFAULT_HOMEGRAPH_SA_FILENAME, validateServiceAccountFile } = require("../../agent/google-homegraph");
const { getClusterConfig } = require("./cluster");
const { renderQrAscii } = require("../../agent/qr-encode");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_PORTAL = "https://pocket-cloud.dev";

function getPaths(
  clusterDir = process.env.CLUSTER_DIR ? path.resolve(process.env.CLUSTER_DIR) : path.join(os.homedir(), ".cluster"),
  cloudflaredDir = process.env.CLOUDFLARED_DIR ? path.resolve(process.env.CLOUDFLARED_DIR) : path.join(os.homedir(), ".cloudflared")
) {
  return {
    clusterDir,
    remoteAuthPath: path.join(clusterDir, "remote-auth.json"),
    remoteConfigPath: path.join(clusterDir, "remote-config.json"),
    googleSmartHomePath: path.join(clusterDir, "google-smarthome.json"),
    googleHomeGraphSaPath: path.join(clusterDir, DEFAULT_HOMEGRAPH_SA_FILENAME),
    cfEnvPath: path.join(clusterDir, "cloudflare.env"),
    cloudflaredTokenPath: path.join(cloudflaredDir, "token"),
  };
}

function reuseTotpFromFile(auth, sourceAuthPath) {
  const resolved = path.resolve(String(sourceAuthPath || "").trim());
  if (!resolved || !fs.existsSync(resolved)) {
    throw new Error(`Source remote-auth.json not found: ${resolved}`);
  }
  const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  const secretBase32 = parsed && parsed.totp && parsed.totp.enabled && parsed.totp.secretBase32;
  if (!secretBase32) {
    throw new Error("Source remote-auth.json does not have an enabled TOTP secret.");
  }
  return auth.enableTotp(secretBase32);
}

function parseEnvFile(filePath) {
  const out = {};
  if (!filePath || !fs.existsSync(filePath)) return out;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 1) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
    out[k] = v;
  }
  return out;
}

function readJsonSafe(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeSecretFileAtomic(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, { mode });
  try { fs.chmodSync(tmp, mode); } catch {}
  fs.renameSync(tmp, filePath);
}

function readArgValue(args, flag, fallback = "") {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return fallback;
}

function promptLine(question) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    let buf = "";
    const onData = (ch) => {
      const s = ch.toString("utf8");
      if (s === "\r" || s === "\n") {
        cleanup();
        process.stdout.write("\n");
        resolve(buf);
      } else if (s === "\u0003") {
        cleanup();
        process.stdout.write("\n");
        process.exit(130);
      } else {
        buf += s;
      }
    };
    const cleanup = () => {
      process.stdin.removeListener("data", onData);
      if (typeof process.stdin.pause === "function") process.stdin.pause();
    };
    process.stdin.resume();
    process.stdin.on("data", onData);
  });
}

function promptHidden(question) {
  if (!process.stdin.isTTY) {
    return promptLine(question);
  }
  return new Promise((resolve) => {
    process.stdout.write(question);
    let buf = "";
    const wasRaw = Boolean(process.stdin.isRaw);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const onData = (chunk) => {
      const s = chunk.toString("utf8");
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(buf);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          if (buf.length > 0) buf = buf.slice(0, -1);
        } else {
          buf += ch;
        }
      }
    };
    const cleanup = () => {
      process.stdin.removeListener("data", onData);
      try { process.stdin.setRawMode(wasRaw); } catch {}
      process.stdin.pause();
    };
    process.stdin.on("data", onData);
  });
}

function getSystemdUnitState(unitName) {
  try {
    const out = execFileSync("systemctl", ["--user", "is-active", unitName], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() || "unknown";
  } catch (err) {
    return (err && err.stdout ? String(err.stdout).trim() : "") || "inactive";
  }
}

async function getRemoteStatus({ clusterDir } = {}) {
  const paths = getPaths(clusterDir);
  const auth = createRemoteAuth({ clusterDir: paths.clusterDir, filePath: paths.remoteAuthPath });
  const authSt = auth.getStatus();
  const cfg = readJsonSafe(paths.remoteConfigPath, {});
  const cfEnv = parseEnvFile(paths.cfEnvPath);
  const gwPort = Number(process.env.REMOTE_GATEWAY_PORT || 8089);

  let gatewayReachable = false;
  try {
    const res = await fetch(`http://127.0.0.1:${gwPort}/_remote/health`, { signal: AbortSignal.timeout(2000) });
    gatewayReachable = res.ok;
  } catch {}

  const systemd =
    process.platform === "linux"
      ? {
          remoteGateway: getSystemdUnitState("pocket-cloud-remote.service"),
          cloudflared: getSystemdUnitState("pocket-cloud-tunnel.service"),
        }
      : null;

  const handle = cfg.handle || authSt.handle || null;
  const domain = cfEnv.CLOUDFLARE_DOMAIN || cfg.domain || "pocket-cloud.dev";
  return {
    ok: true,
    portalUrl: `https://${domain}`,
    clusterUrl: handle ? `https://${handle}.${domain}` : null,
    handle,
    gateway: {
      bind: `127.0.0.1:${gwPort}`,
      reachable: gatewayReachable,
    },
    auth: {
      passphraseConfigured: authSt.configured,
      totpEnabled: authSt.totpEnabled,
      passphraseUpdatedAt: authSt.passphraseUpdatedAt,
    },
    tunnelTokenPresent: fs.existsSync(paths.cloudflaredTokenPath),
    cloudflareAdminConfigured: Boolean(cfEnv.POCKET_CLOUD_REMOTE_ADMIN_SECRET),
    systemd,
  };
}

function renderSystemdUnit(templateFile, replacements) {
  let raw = fs.readFileSync(path.join(REPO_ROOT, "templates", "systemd", templateFile), "utf8");
  for (const [k, v] of Object.entries(replacements)) {
    raw = raw.split(k).join(v);
  }
  return raw;
}

function installLocalSystemdServices({ nodeBin = process.execPath, repoRoot = REPO_ROOT, cloudflaredBin } = {}) {
  const unitDir = path.join(os.homedir(), ".config", "systemd", "user");
  fs.mkdirSync(unitDir, { recursive: true });
  const cfBin =
    cloudflaredBin ||
    [path.join(os.homedir(), ".local", "bin", "cloudflared"), "/usr/local/bin/cloudflared", "/usr/bin/cloudflared"].find(
      (p) => fs.existsSync(p)
    ) ||
    "cloudflared";

  const remoteUnit = renderSystemdUnit("pocket-cloud-remote.service", {
    __NODE_BIN__: nodeBin,
    __REPO_ROOT__: repoRoot,
  });
  const tunnelUnit = renderSystemdUnit("pocket-cloud-tunnel.service", {
    __CLOUDFLARED_BIN__: cfBin,
  });

  fs.writeFileSync(path.join(unitDir, "pocket-cloud-remote.service"), remoteUnit, { mode: 0o644 });
  fs.writeFileSync(path.join(unitDir, "pocket-cloud-tunnel.service"), tunnelUnit, { mode: 0o644 });
  execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
  execFileSync("systemctl", ["--user", "enable", "--now", "pocket-cloud-remote.service", "pocket-cloud-tunnel.service"], {
    stdio: "inherit",
  });
}

async function runTotpEnrollment(auth, paths) {
  const cfg = readJsonSafe(paths.remoteConfigPath, {});
  const authSt = auth.getStatus();
  const handle = cfg.handle || authSt.handle;
  const secret = auth.generateTotpSecret();
  const label = handle ? `${handle}.pocket-cloud.dev` : "owner";
  const uri = auth.buildOtpAuthUri({ secretBase32: secret, accountLabel: label });
  console.log("\nScan this QR code in your Authenticator app:\n");
  console.log(renderQrAscii(uri, { margin: 2 }));
  console.log(`\n  Manual key (Base32): ${secret}`);
  console.log(`  otpauth URI:         ${uri}\n`);
  const code = (await promptLine("Enter the current 6-digit code to verify: ")).trim();
  if (!auth.verifyTotpCode(secret, code)) {
    throw new Error("TOTP code verification failed; TOTP was NOT enabled.");
  }
  auth.enableTotp(secret);
  console.log("Verified and enabled TOTP two-factor authentication.");
}

async function handleSetPassphrase(args) {
  const paths = getPaths();
  const auth = createRemoteAuth({ clusterDir: paths.clusterDir, filePath: paths.remoteAuthPath });
  const enableTotpFlag = args.includes("--totp");
  const disableTotpFlag = args.includes("--disable-totp");
  const reuseTotpPath = readArgValue(args, "--reuse-totp-from", "");

  const p1 = await promptHidden("Enter new Remote Passphrase (min 16 characters): ");
  const p2 = await promptHidden("Confirm Remote Passphrase: ");
  if (p1 !== p2) {
    throw new Error("Passphrases did not match");
  }
  await auth.setPassphrase(p1);
  console.log("Saved remote passphrase (scrypt-v1) & rotated active session epoch.");

  if (disableTotpFlag) {
    auth.disableTotp();
    console.log("Disabled TOTP two-factor authentication.");
  } else if (reuseTotpPath) {
    reuseTotpFromFile(auth, reuseTotpPath);
    console.log("Reused existing TOTP two-factor secret from source profile.");
  } else if (enableTotpFlag) {
    await runTotpEnrollment(auth, paths);
  }
}

async function handleTotpCommand(args) {
  const sub = args[0] && !args[0].startsWith("--") ? args[0] : "setup";
  const paths = getPaths();
  const auth = createRemoteAuth({ clusterDir: paths.clusterDir, filePath: paths.remoteAuthPath });
  const reuseTotpPath = readArgValue(args, "--reuse-totp-from", "");
  if (sub === "setup" || sub === "enable") {
    if (!auth.isConfigured()) {
      throw new Error("Set a remote passphrase first: ./scripts/clusterctl remote set-passphrase --totp");
    }
    if (reuseTotpPath) {
      reuseTotpFromFile(auth, reuseTotpPath);
      console.log("Reused existing TOTP two-factor secret from source profile.");
      return;
    }
    await runTotpEnrollment(auth, paths);
    return;
  }
  if (sub === "disable") {
    auth.disableTotp();
    console.log("Disabled TOTP two-factor authentication.");
    return;
  }
  throw new Error(`Unknown totp subcommand '${sub}'`);
}

async function handleConnect(args) {
  const paths = getPaths();
  const handle = String(readArgValue(args, "--handle", "")).trim().toLowerCase();
  const inviteCode = String(readArgValue(args, "--invite", "")).trim();
  const byoCname = String(readArgValue(args, "--byo-cname", "")).trim();
  const portal = String(readArgValue(args, "--portal", DEFAULT_PORTAL)).trim().replace(/\/+$/, "");
  const skipService = args.includes("--no-service");

  if (!handle) {
    throw new Error("Missing --handle <name> (e.g. --handle alice)");
  }
  if (!inviteCode) {
    throw new Error("Missing --invite <code>");
  }

  const res = await fetch(`${portal}/api/handles/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      handle,
      inviteCode,
      mode: byoCname ? "byo" : "managed",
      cnameTarget: byoCname || undefined,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Handle claim failed (HTTP ${res.status})`);
  }

  if (data.tunnelToken) {
    writeSecretFileAtomic(paths.cloudflaredTokenPath, data.tunnelToken + "\n", 0o600);
  }
  writeSecretFileAtomic(
    paths.remoteConfigPath,
    JSON.stringify(
      {
        handle: data.handle,
        url: data.url,
        portal,
        mode: data.mode || "managed",
        manageToken: data.manageToken,
        claimedAt: new Date().toISOString(),
      },
      null,
      2
    ) + "\n",
    0o600
  );

  const cleanRemoteUrl = String(data.url || "").trim().replace(/\/+$/, "");
  const agyPrefsPath = path.join(paths.clusterDir, "agy-prefs.json");
  if (/^https?:\/\//i.test(cleanRemoteUrl) && fs.existsSync(agyPrefsPath)) {
    const agyPrefs = readJsonSafe(agyPrefsPath, null);
    if (
      agyPrefs &&
      agyPrefs.push &&
      (!agyPrefs.push.clickBaseUrl || agyPrefs.push.clickBaseUrl === "http://pocket-cloud.local:8080")
    ) {
      agyPrefs.push.clickBaseUrl = cleanRemoteUrl;
      agyPrefs.updatedAt = new Date().toISOString();
      writeSecretFileAtomic(agyPrefsPath, JSON.stringify(agyPrefs, null, 2) + "\n", 0o600);
    }
  }

  const auth = createRemoteAuth({ clusterDir: paths.clusterDir, filePath: paths.remoteAuthPath });
  auth.setHandle(data.handle);

  if (!skipService && process.platform === "linux" && !process.env.TERMUX_VERSION) {
    installLocalSystemdServices();
  }

  console.log(`Connected Pocket Cloud remote endpoint: ${data.url}`);
  if (!auth.isConfigured()) {
    console.log("Next step: lock down remote access by setting your passphrase:");
    console.log("  ./scripts/clusterctl remote set-passphrase --totp");
  }
}

async function handleInvite(args) {
  const sub = args[0] && !args[0].startsWith("--") ? args[0] : "list";
  const rest = args[0] === sub ? args.slice(1) : args;
  const paths = getPaths();
  const cfEnv = parseEnvFile(paths.cfEnvPath);
  const adminSecret = process.env.POCKET_CLOUD_REMOTE_ADMIN_SECRET || cfEnv.POCKET_CLOUD_REMOTE_ADMIN_SECRET || "";
  if (!adminSecret) {
    throw new Error("Missing POCKET_CLOUD_REMOTE_ADMIN_SECRET in ~/.cluster/cloudflare.env");
  }
  const portal = String(readArgValue(rest, "--portal", `https://${cfEnv.CLOUDFLARE_DOMAIN || "pocket-cloud.dev"}`))
    .trim()
    .replace(/\/+$/, "");

  const headers = {
    Authorization: `Bearer ${adminSecret}`,
    "Content-Type": "application/json",
  };

  if (sub === "create") {
    const label = readArgValue(rest, "--label", "invited-user");
    const maxUses = Number(readArgValue(rest, "--uses", "1")) || 1;
    const days = Number(readArgValue(rest, "--days", "14")) || 14;
    const res = await fetch(`${portal}/api/admin/invites`, {
      method: "POST",
      headers,
      body: JSON.stringify({ label, maxUses, ttlDays: days }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `Invite create failed (HTTP ${res.status})`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === "list") {
    const res = await fetch(`${portal}/api/admin/invites`, { headers, signal: AbortSignal.timeout(15000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `Invite list failed (HTTP ${res.status})`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (sub === "revoke") {
    const id = rest[0];
    if (!id) throw new Error("Usage: clusterctl remote invite revoke <invite-id>");
    const res = await fetch(`${portal}/api/admin/invites/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `Invite revoke failed (HTTP ${res.status})`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  throw new Error(`Unknown invite subcommand '${sub}'`);
}

async function handleTokenCommand(args) {
  const asJson = args.includes("--json");
  const scope = readArgValue(args, "--scope", "even-caster");
  const daysRaw = parseInt(readArgValue(args, "--days", "90"), 10);
  const days = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(365, daysRaw) : 90;

  const paths = getPaths();
  const auth = createRemoteAuth({ clusterDir: paths.clusterDir, filePath: paths.remoteAuthPath });
  if (!auth.isConfigured()) {
    throw new Error("Remote passphrase is not configured yet. Run: ./scripts/clusterctl remote set-passphrase");
  }

  const issued = auth.issueDeviceToken({ scope, ttlSec: days * 86400 });
  const cfg = readJsonSafe(paths.remoteConfigPath, {});
  const cfEnv = parseEnvFile(paths.cfEnvPath);
  const authSt = auth.getStatus();
  const handle = cfg.handle || authSt.handle || null;
  const domain = cfEnv.CLOUDFLARE_DOMAIN || cfg.domain || "pocket-cloud.dev";
  const publicOrigin = handle ? `https://${handle}.${domain}` : null;
  const baseUrl = publicOrigin ? `${publicOrigin}/even-caster/api/v1` : null;
  const completionsUrl = baseUrl ? `${baseUrl}/chat/completions` : null;
  const lanBaseUrl = "http://pocket-cloud.local:8080/even-caster/api/v1";
  const riddlesDiaryUrl = publicOrigin ? `${publicOrigin}/riddles-diary` : null;
  const riddlesDiaryLanUrl = "http://pocket-cloud.local:8080/riddles-diary";

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          scope: issued.scope,
          token: issued.token,
          expiresAt: issued.expiresAt,
          evenAppUrl: publicOrigin,
          baseUrl,
          completionsUrl,
          lanBaseUrl,
          riddlesDiaryUrl,
          riddlesDiaryLanUrl,
          model: "pocket-cloud-agy",
        },
        null,
        2
      )
    );
    return;
  }

  if (issued.scope === "riddles-diary") {
    console.log("Riddle's Diary — Remote Access Setup");
    console.log("-----------------------------------");
    console.log(`Public URL:   ${riddlesDiaryUrl || "(none — run remote claim first)"}`);
    console.log(`LAN URL:      ${riddlesDiaryLanUrl}`);
    console.log(`Bearer Token: ${issued.token}`);
    console.log(`Scope:        ${issued.scope}`);
    console.log(`Expires:      ${issued.expiresAt}`);
    return;
  }

  console.log("Even Realities G2 — Even AI Custom Agent Setup");
  console.log("---------------------------------------------");
  if (publicOrigin) {
    console.log(`Even App URL:     ${publicOrigin}`);
  }
  console.log(`Base URL:         ${baseUrl || lanBaseUrl}`);
  console.log(`Completions URL:  ${completionsUrl || `${lanBaseUrl}/chat/completions`}`);
  if (baseUrl) {
    console.log(`LAN Base URL:     ${lanBaseUrl}`);
  }
  console.log(`Model ID:         pocket-cloud-agy (or pocket-cloud-fast)`);
  console.log(`Bearer Token:     ${issued.token}`);
  console.log(`Scope:            ${issued.scope}`);
  console.log(`Expires:          ${issued.expiresAt}`);
  console.log("\nPaste into Even App -> Even AI -> Settings -> Agent configuration -> Custom agent.");
}

async function postLocalFulfillment(body) {
  const { clusterToken } = getClusterConfig();
  const agentPort = Number(process.env.AGENT_PORT || process.env.PORT || 8080);
  const headers = { "Content-Type": "application/json" };
  if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
  const res = await fetch(`http://127.0.0.1:${agentPort}/api/google-smarthome/fulfillment`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Local fulfillment failed (HTTP ${res.status})`);
  }
  return data;
}

async function getLocalGoogleHomeStatus() {
  const { clusterToken } = getClusterConfig();
  const agentPort = Number(process.env.AGENT_PORT || process.env.PORT || 8080);
  const headers = {};
  if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
  try {
    const res = await fetch(`http://127.0.0.1:${agentPort}/api/google-smarthome/status`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch {
    return null;
  }
}

async function postLocalGoogleHomeAction(apiPath, body = {}) {
  const { clusterToken } = getClusterConfig();
  const agentPort = Number(process.env.AGENT_PORT || process.env.PORT || 8080);
  const headers = { "Content-Type": "application/json" };
  if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
  const res = await fetch(`http://127.0.0.1:${agentPort}${apiPath}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && data.ok !== false, status: res.status, data };
}

function normalizeGoogleDeviceIdArg(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  return clean.startsWith("pc-light:") ? clean : `pc-light:${clean}`;
}

async function handleGoogleHomeCommand(args) {
  const sub = args[0] && !args[0].startsWith("--") ? args[0] : "status";
  const rest = args[0] === sub ? args.slice(1) : args;
  const asJson = args.includes("--json");
  const paths = getPaths();
  const googleOAuth = createGoogleOAuthStore({ clusterDir: paths.clusterDir, filePath: paths.googleSmartHomePath });

  if (sub === "status" || sub === "setup" || sub === "rotate") {
    const projectIdArg = args.includes("--project-id") ? readArgValue(args, "--project-id", "") : undefined;
    const rotate = sub === "rotate" || args.includes("--rotate");
    let creds = googleOAuth.getCredentials();
    if (sub === "setup" || rotate || projectIdArg !== undefined) {
      creds = googleOAuth.ensureConfigured(projectIdArg !== undefined ? { projectId: projectIdArg } : {});
      if (rotate) {
        creds = googleOAuth.rotateSecret();
      }
    }
    const cfg = readJsonSafe(paths.remoteConfigPath, {});
    const cfEnv = parseEnvFile(paths.cfEnvPath);
    const auth = createRemoteAuth({ clusterDir: paths.clusterDir, filePath: paths.remoteAuthPath });
    const authSt = auth.getStatus();
    const handle = cfg.handle || authSt.handle || null;
    const domain = cfEnv.CLOUDFLARE_DOMAIN || cfg.domain || "pocket-cloud.dev";
    const publicOrigin = handle ? `https://${handle}.${domain}` : null;
    const targetCount = getSafeLightTargets().length;
    const showSecret = sub === "setup" || rotate || args.includes("--show-secret");
    const liveStatus = await getLocalGoogleHomeStatus();
    const saPath = creds.homeGraphServiceAccountPath || paths.googleHomeGraphSaPath;
    const localHg = liveStatus && liveStatus.homeGraph ? liveStatus.homeGraph : (() => {
      const check = validateServiceAccountFile(saPath);
      return check.ok
        ? { configured: true, serviceAccountPath: saPath, clientEmail: check.clientEmail, projectId: check.projectId, error: null }
        : { configured: false, serviceAccountPath: saPath, clientEmail: "", projectId: "", error: fs.existsSync(saPath) ? check.error : null };
    })();
    const keepalive = liveStatus && liveStatus.keepalive ? liveStatus.keepalive : null;
    const reportStateActive = Boolean(
      liveStatus && liveStatus.willReportState !== undefined
        ? liveStatus.willReportState
        : creds.enabled && creds.linked !== false && creds.reportStateEnabled !== false && localHg.configured
    );

    const out = {
      ok: true,
      configured: creds.configured,
      enabled: creds.enabled,
      linked: creds.linked !== false,
      publicOrigin,
      fulfillmentUrl: publicOrigin ? `${publicOrigin}/api/google-smarthome/fulfillment` : null,
      authorizationUrl: publicOrigin ? `${publicOrigin}/_remote/oauth/authorize` : null,
      tokenUrl: publicOrigin ? `${publicOrigin}/_remote/oauth/token` : null,
      clientId: creds.clientId || null,
      ...(showSecret ? { clientSecret: creds.clientSecret || null } : { hasClientSecret: Boolean(creds.clientSecret) }),
      projectId: creds.projectId || null,
      agentUserId: creds.agentUserId || null,
      exposedLightTargets: targetCount,
      autoSyncIntervalHours: creds.autoSyncIntervalHours,
      reportStateEnabled: creds.reportStateEnabled !== false,
      willReportState: reportStateActive,
      homeGraph: localHg,
      keepalive,
      updatedAt: creds.updatedAt,
    };

    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }

    console.log("Google Smart Home Bridge (Lights Only)");
    console.log("--------------------------------------");
    console.log(`Status:               ${creds.configured ? (creds.enabled ? (creds.linked !== false ? "configured & enabled" : "configured (DISCONNECTED)") : "disabled") : "NOT CONFIGURED (run: ./scripts/clusterctl remote google-home setup)"}`);
    console.log(`Exposed Light Targets:${String(targetCount).padStart(3)} (locks & critical plugs excluded)`);
    if (publicOrigin) {
      console.log(`Fulfillment URL:      ${out.fulfillmentUrl}`);
      console.log(`Authorization URL:    ${out.authorizationUrl}`);
      console.log(`Token URL:            ${out.tokenUrl}`);
    } else {
      console.log("Public Origin:        (not connected — run: ./scripts/clusterctl remote connect)");
    }
    console.log(`Client ID:            ${creds.clientId || "(none)"}`);
    console.log(`Client Secret:        ${showSecret ? creds.clientSecret : creds.clientSecret ? "(hidden — pass --show-secret or run setup)" : "(none)"}`);
    console.log(`Project ID Lock:      ${creds.projectId || "(any Google Cloud-to-Cloud project)"}`);
    console.log(`Agent User ID:        ${creds.agentUserId || "(auto)"}`);
    console.log(
      `HomeGraph Auto-Sync:  ${localHg.configured ? `configured (${localHg.clientEmail}) — every ${creds.autoSyncIntervalHours > 0 ? `${creds.autoSyncIntervalHours}h` : "manual only"}` : localHg.error ? `ERROR (${localHg.error})` : "NOT CONFIGURED"}`
    );
    console.log(
      `Report State:         ${reportStateActive ? "enabled (willReportState=true)" : creds.reportStateEnabled === false ? "disabled" : "disabled (waiting for HomeGraph key)"}`
    );
    if (keepalive) {
      console.log(`Last SYNC:            ${keepalive.lastSyncAt || "(none since restart)"}`);
      console.log(
        `Last RequestSync:     ${keepalive.lastRequestSyncAt ? `${keepalive.lastRequestSyncAt} (${keepalive.lastRequestSyncOk ? "ok" : keepalive.lastRequestSyncError || "error"})` : "(none)"}`
      );
      console.log(
        `Last ReportState:     ${keepalive.lastReportStateAt ? `${keepalive.lastReportStateAt} (${keepalive.lastReportStateOk ? "ok" : keepalive.lastReportStateError || "error"})` : "(none)"}`
      );
      if (keepalive.consecutiveHomeGraph404s > 0) {
        console.log(`HomeGraph 404 Count:  ${keepalive.consecutiveHomeGraph404s}`);
      }
    }
    if (!localHg.configured && !showSecret) {
      console.log("\nTo stop recurring 24h / manual sync drops:");
      console.log("  1. Google Cloud Console -> OAuth consent screen -> set Publishing status to In Production (not Testing).");
      console.log("  2. Enable HomeGraph API in that Google Cloud project -> IAM -> Service Accounts -> create JSON key.");
      console.log("  3. Run: ./scripts/clusterctl remote google-home set-homegraph-key /path/to/key.json");
    }
    if (showSecret) {
      console.log("\nGoogle Home Developer Console Setup (4 steps):");
      console.log("  1. Go to https://console.home.google.com/projects -> Create project -> Cloud-to-cloud -> Add integration.");
      console.log(`  2. Under Develop -> Setup -> Cloud fulfillment URL, paste: ${out.fulfillmentUrl || "https://<handle>.pocket-cloud.dev/api/google-smarthome/fulfillment"}`);
      console.log("  3. Under Account linking (OAuth 2.0 Authorization Code), paste Client ID, Client Secret, Authorization URL, and Token URL above.");
      console.log("  4. Click Save -> Test -> then in the Google Home mobile app: Devices -> + Add -> Works with Google Home -> [test] <your project>.");
    }
    return;
  }

  if (sub === "set-homegraph-key") {
    const srcPath = rest[0] && !rest[0].startsWith("--") ? path.resolve(rest[0]) : "";
    if (!srcPath) {
      throw new Error("Usage: clusterctl remote google-home set-homegraph-key <path-to-sa.json> [--interval-hours N] [--no-report-state]");
    }
    const validation = validateServiceAccountFile(srcPath);
    if (!validation.ok) {
      throw new Error(validation.error);
    }
    const intervalRaw = rest.includes("--interval-hours") ? readArgValue(rest, "--interval-hours", "") : undefined;
    const intervalHours = intervalRaw !== undefined ? Number(intervalRaw) : undefined;
    if (intervalHours !== undefined && (!Number.isFinite(intervalHours) || intervalHours < 0 || intervalHours > 168)) {
      throw new Error("Invalid --interval-hours (expected 0 to disable or integer 1..168)");
    }
    const reportStateEnabled = rest.includes("--no-report-state") ? false : undefined;

    const destPath = paths.googleHomeGraphSaPath;
    fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${destPath}.tmp.${process.pid}`;
    fs.copyFileSync(srcPath, tmpPath);
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, destPath);

    const existing = googleOAuth.getCredentials();
    const updated = googleOAuth.configureHomeGraph({
      serviceAccountPath: destPath,
      projectId: existing.projectId ? undefined : validation.projectId,
      autoSyncIntervalHours: intervalHours,
      reportStateEnabled,
    });

    const syncAttempt = await postLocalGoogleHomeAction("/api/google-smarthome/request-sync", { async: true }).catch((err) => ({
      ok: false,
      status: 0,
      data: { error: String((err && err.message) || err) },
    }));

    const out = {
      ok: true,
      serviceAccountPath: destPath,
      clientEmail: validation.clientEmail,
      projectId: validation.projectId,
      autoSyncIntervalHours: updated.autoSyncIntervalHours,
      reportStateEnabled: updated.reportStateEnabled,
      initialRequestSync: syncAttempt,
    };
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(`Installed HomeGraph service account key: ${destPath} (mode 0600)`);
    console.log(`Service Account:      ${validation.clientEmail}`);
    console.log(`GCP Project ID:       ${validation.projectId}`);
    console.log(`Auto-Sync Interval:   ${updated.autoSyncIntervalHours > 0 ? `${updated.autoSyncIntervalHours}h` : "disabled"}`);
    console.log(`Report State:         ${updated.reportStateEnabled ? "enabled" : "disabled"}`);
    if (syncAttempt.ok) {
      console.log("Initial requestSync:  OK");
    } else {
      console.log(`Initial requestSync:  FAILED (${(syncAttempt.data && syncAttempt.data.error) || `HTTP ${syncAttempt.status}`})`);
    }
    return;
  }

  if (sub === "request-sync") {
    const syncAttempt = await postLocalGoogleHomeAction("/api/google-smarthome/request-sync", { async: true });
    if (asJson) {
      console.log(JSON.stringify(syncAttempt.data, null, 2));
    } else if (syncAttempt.ok) {
      console.log("HomeGraph requestSync succeeded.");
    } else {
      console.log(`HomeGraph requestSync failed: ${(syncAttempt.data && syncAttempt.data.error) || `HTTP ${syncAttempt.status}`}`);
    }
    if (!syncAttempt.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (sub === "report-state") {
    const repAttempt = await postLocalGoogleHomeAction("/api/google-smarthome/report-state", {});
    if (asJson) {
      console.log(JSON.stringify(repAttempt.data, null, 2));
    } else if (repAttempt.ok) {
      if (repAttempt.data && repAttempt.data.skipped) {
        console.log(`HomeGraph reportState skipped (${repAttempt.data.reason}).`);
      } else {
        console.log(`HomeGraph reportState succeeded (${(repAttempt.data && repAttempt.data.deviceCount) || 0} device(s)).`);
      }
    } else {
      console.log(`HomeGraph reportState failed: ${(repAttempt.data && repAttempt.data.error) || `HTTP ${repAttempt.status}`}`);
    }
    if (!repAttempt.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (sub === "test-sync") {
    const resp = await postLocalFulfillment({
      requestId: `cli-sync-${Date.now()}`,
      inputs: [{ intent: "action.devices.SYNC" }],
    });
    if (asJson) {
      console.log(JSON.stringify(resp, null, 2));
      return;
    }
    const devs = (resp && resp.payload && resp.payload.devices) || [];
    console.log(`SYNC returned ${devs.length} light target(s):`);
    console.log("ID                             | Name                       | Room                 | Traits");
    console.log("-------------------------------+----------------------------+----------------------+-------------------------");
    for (const d of devs) {
      const id = String(d.id || "").padEnd(30).slice(0, 30);
      const name = String((d.name && d.name.name) || "").padEnd(26).slice(0, 26);
      const room = String(d.roomHint || "(house/floor)").padEnd(20).slice(0, 20);
      const traits = (d.traits || []).map((t) => String(t).split(".").pop()).join(", ");
      console.log(`${id} | ${name} | ${room} | ${traits}`);
    }
    return;
  }

  if (sub === "test-query") {
    const rawTarget = rest[0] && !rest[0].startsWith("--") ? rest[0] : "";
    let ids = [];
    if (rawTarget) {
      ids = [normalizeGoogleDeviceIdArg(rawTarget)];
    } else {
      const syncResp = await postLocalFulfillment({
        requestId: `cli-sync-${Date.now()}`,
        inputs: [{ intent: "action.devices.SYNC" }],
      });
      ids = ((syncResp && syncResp.payload && syncResp.payload.devices) || []).map((d) => d.id);
    }
    const resp = await postLocalFulfillment({
      requestId: `cli-query-${Date.now()}`,
      inputs: [{ intent: "action.devices.QUERY", payload: { devices: ids.map((id) => ({ id })) } }],
    });
    if (asJson) {
      console.log(JSON.stringify(resp, null, 2));
      return;
    }
    const map = (resp && resp.payload && resp.payload.devices) || {};
    for (const [id, st] of Object.entries(map)) {
      if (st.status === "ERROR") {
        console.log(`${id}: ERROR (${st.errorCode})`);
        continue;
      }
      const bri = typeof st.brightness === "number" ? ` bri=${st.brightness}%` : "";
      const col = st.color
        ? st.color.temperatureK
          ? ` temp=${st.color.temperatureK}K`
          : typeof st.color.spectrumRgb === "number"
            ? ` rgb=#${st.color.spectrumRgb.toString(16).padStart(6, "0")}`
            : ""
        : "";
      console.log(`${id}: online=${st.online} on=${st.on}${bri}${col}`);
    }
    return;
  }

  if (sub === "test-exec") {
    const rawTarget = rest[0] && !rest[0].startsWith("--") ? rest[0] : "";
    const stateArg = rest[1] && !rest[1].startsWith("--") ? rest[1].toLowerCase() : "";
    if (!rawTarget || (stateArg !== "on" && stateArg !== "off")) {
      throw new Error("Usage: clusterctl remote google-home test-exec <targetId> <on|off> [--brightness PCT] [--temp K] [--rgb RRGGBB]");
    }
    const devId = normalizeGoogleDeviceIdArg(rawTarget);
    const execution = [];
    if (rest.includes("--brightness")) {
      const pct = Math.max(0, Math.min(100, parseInt(readArgValue(rest, "--brightness", "100"), 10) || 0));
      execution.push({
        command: "action.devices.commands.BrightnessAbsolute",
        params: { brightness: stateArg === "off" ? 0 : pct },
      });
    } else {
      execution.push({
        command: "action.devices.commands.OnOff",
        params: { on: stateArg === "on" },
      });
    }
    if (rest.includes("--temp")) {
      const k = parseInt(readArgValue(rest, "--temp", "2700"), 10) || 2700;
      execution.push({
        command: "action.devices.commands.ColorAbsolute",
        params: { color: { temperature: k } },
      });
    }
    if (rest.includes("--rgb")) {
      const hex = readArgValue(rest, "--rgb", "ffffff").replace(/^#/, "");
      const rgbInt = parseInt(hex, 16);
      if (Number.isFinite(rgbInt)) {
        execution.push({
          command: "action.devices.commands.ColorAbsolute",
          params: { color: { spectrumRGB: rgbInt } },
        });
      }
    }
    const resp = await postLocalFulfillment({
      requestId: `cli-exec-${Date.now()}`,
      inputs: [
        {
          intent: "action.devices.EXECUTE",
          payload: {
            commands: [{ devices: [{ id: devId }], execution }],
          },
        },
      ],
    });
    console.log(JSON.stringify(resp, null, 2));
    return;
  }

  throw new Error(`Unknown google-home subcommand '${sub}'`);
}

async function handleRemoteCommand(args) {
  const sub = args[0] && !args[0].startsWith("--") ? args[0] : "status";
  const rest = args[0] === sub ? args.slice(1) : args;
  const asJson = args.includes("--json");

  if (sub === "status") {
    const st = await getRemoteStatus();
    if (asJson) {
      console.log(JSON.stringify(st, null, 2));
    } else {
      console.log(`Portal URL:         ${st.portalUrl}`);
      console.log(`Cluster Remote URL: ${st.clusterUrl || "(not connected)"}`);
      console.log(`Lockdown Gateway:   http://${st.gateway.bind} (${st.gateway.reachable ? "reachable" : "down"})`);
      console.log(`Passphrase:         ${st.auth.passphraseConfigured ? "configured" : "NOT SET (fail-closed locked)"}`);
      console.log(`TOTP 2FA:           ${st.auth.totpEnabled ? "enabled" : "disabled"}`);
      console.log(`Tunnel Token:       ${st.tunnelTokenPresent ? "present (~/.cloudflared/token)" : "missing"}`);
      if (st.systemd) {
        console.log(`Systemd Units:      remote=${st.systemd.remoteGateway}, tunnel=${st.systemd.cloudflared}`);
      }
    }
    return;
  }

  if (sub === "token") {
    await handleTokenCommand(rest);
    return;
  }

  if (sub === "set-passphrase") {
    await handleSetPassphrase(rest);
    return;
  }

  if (sub === "totp") {
    await handleTotpCommand(rest);
    return;
  }

  if (sub === "revoke-sessions") {
    const paths = getPaths();
    const auth = createRemoteAuth({ clusterDir: paths.clusterDir, filePath: paths.remoteAuthPath });
    auth.revokeAllSessions();
    console.log("Rotated remote session epoch; all active *.pocket-cloud.dev cookies are now invalid.");
    return;
  }

  if (sub === "connect") {
    await handleConnect(rest);
    return;
  }

  if (sub === "disconnect") {
    const paths = getPaths();
    const cfg = readJsonSafe(paths.remoteConfigPath, {});
    if (!cfg.handle || !cfg.manageToken) {
      throw new Error("No local remote handle configured in ~/.cluster/remote-config.json");
    }
    const portal = (cfg.portal || DEFAULT_PORTAL).replace(/\/+$/, "");
    const res = await fetch(`${portal}/api/handles/${encodeURIComponent(cfg.handle)}`, {
      method: "DELETE",
      headers: { "X-Manage-Token": cfg.manageToken },
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `Disconnect failed (HTTP ${res.status})`);
    try { fs.unlinkSync(paths.remoteConfigPath); } catch {}
    try { fs.unlinkSync(paths.cloudflaredTokenPath); } catch {}
    console.log(`Disconnected and removed remote handle '${cfg.handle}'.`);
    return;
  }

  if (sub === "invite") {
    await handleInvite(rest);
    return;
  }

  if (sub === "google-home") {
    await handleGoogleHomeCommand(rest);
    return;
  }

  throw new Error(`Unknown remote subcommand '${sub}'`);
}

module.exports = {
  getPaths,
  reuseTotpFromFile,
  getRemoteStatus,
  handleRemoteCommand,
  parseEnvFile,
  renderSystemdUnit,
};
