"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { createRemoteAuth } = require("../../agent/remote-auth");
const { renderQrAscii } = require("../../agent/qr-encode");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const DEFAULT_PORTAL = "https://pocket-cloud.dev";

function getPaths(clusterDir = path.join(os.homedir(), ".cluster")) {
  return {
    clusterDir,
    remoteAuthPath: path.join(clusterDir, "remote-auth.json"),
    remoteConfigPath: path.join(clusterDir, "remote-config.json"),
    cfEnvPath: path.join(clusterDir, "cloudflare.env"),
    cloudflaredTokenPath: path.join(os.homedir(), ".cloudflared", "token"),
  };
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
  } else if (enableTotpFlag) {
    await runTotpEnrollment(auth, paths);
  }
}

async function handleTotpCommand(args) {
  const sub = args[0] && !args[0].startsWith("--") ? args[0] : "setup";
  const paths = getPaths();
  const auth = createRemoteAuth({ clusterDir: paths.clusterDir, filePath: paths.remoteAuthPath });
  if (sub === "setup" || sub === "enable") {
    if (!auth.isConfigured()) {
      throw new Error("Set a remote passphrase first: ./scripts/clusterctl remote set-passphrase --totp");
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

  throw new Error(`Unknown remote subcommand '${sub}'`);
}

module.exports = {
  getRemoteStatus,
  handleRemoteCommand,
  parseEnvFile,
  renderSystemdUnit,
};
