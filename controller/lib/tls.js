"use strict";

const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { REPO_ROOT, loadInventory, getNode, nodeRequest } = require("./cluster");

function getTlsDir(tlsDir = null) {
  return path.resolve(tlsDir || process.env.POCKET_CLOUD_TLS_DIR || path.join(REPO_ROOT, ".cluster", "tls"));
}

function collectClusterSans({ repoRoot = REPO_ROOT, extraSans = [] } = {}) {
  const dnsSet = new Set(["pocket-cloud.local", "localhost"]);
  const ipSet = new Set(["127.0.0.1"]);

  // Catalog app hostnames
  try {
    const catPath = path.join(repoRoot, "apps", "catalog.json");
    if (fs.existsSync(catPath)) {
      const cat = JSON.parse(fs.readFileSync(catPath, "utf8"));
      for (const spec of Object.values((cat && cat.apps) || {})) {
        if (spec && spec.hostname) dnsSet.add(String(spec.hostname).trim());
      }
    }
  } catch {}

  // Inventory node hostnames & IPs
  try {
    const inv = loadInventory();
    for (const n of inv.nodes || []) {
      if (!n) continue;
      if (n.id) dnsSet.add(`${n.id}.local`);
      if (n.mdnsHost) dnsSet.add(String(n.mdnsHost).trim());
      if (n.lanIp) ipSet.add(String(n.lanIp).trim());
      if (n.tailscaleIp) ipSet.add(String(n.tailscaleIp).trim());
    }
  } catch {}

  for (const s of extraSans || []) {
    const clean = String(s || "").trim();
    if (!clean) continue;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) ipSet.add(clean);
    else dnsSet.add(clean.replace(/^DNS:|^IP:/i, ""));
  }

  return {
    dns: Array.from(dnsSet).filter(Boolean).sort(),
    ips: Array.from(ipSet).filter(Boolean).sort(),
  };
}

function formatOpenSslSans({ dns = [], ips = [] }) {
  const lines = [];
  dns.forEach((d, idx) => lines.push(`DNS.${idx + 1} = ${d}`));
  ips.forEach((ip, idx) => lines.push(`IP.${idx + 1} = ${ip}`));
  return lines.join("\n");
}

function ensureClusterCa({ tlsDir = null, force = false } = {}) {
  const dir = getTlsDir(tlsDir);
  const caKeyPath = path.join(dir, "root-ca.key");
  const caCertPath = path.join(dir, "root-ca.crt");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  if (!force && fs.existsSync(caKeyPath) && fs.existsSync(caCertPath)) {
    return { tlsDir: dir, caKeyPath, caCertPath, created: false };
  }

  const cnfPath = path.join(os.tmpdir(), `pc-ca-${process.pid}-${Date.now()}.cnf`);
  const cnf = [
    "[ req ]",
    "distinguished_name = dn",
    "x509_extensions = v3_ca",
    "prompt = no",
    "",
    "[ dn ]",
    "C = US",
    "O = Pocket Cloud",
    "CN = Pocket Cloud Local Root CA",
    "",
    "[ v3_ca ]",
    "subjectKeyIdentifier = hash",
    "authorityKeyIdentifier = keyid:always,issuer",
    "basicConstraints = critical, CA:TRUE, pathlen:0",
    "keyUsage = critical, digitalSignature, cRLSign, keyCertSign",
    "",
  ].join("\n");

  try {
    fs.writeFileSync(cnfPath, cnf, { mode: 0o600 });
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-new",
        "-nodes",
        "-newkey",
        "rsa:2048",
        "-sha256",
        "-days",
        "3650",
        "-keyout",
        caKeyPath,
        "-out",
        caCertPath,
        "-config",
        cnfPath,
      ],
      { stdio: "pipe", timeout: 20000 }
    );
    fs.chmodSync(caKeyPath, 0o600);
    fs.chmodSync(caCertPath, 0o644);
  } finally {
    try {
      fs.rmSync(cnfPath, { force: true });
    } catch {}
  }

  return { tlsDir: dir, caKeyPath, caCertPath, created: true };
}

function issueServerCert({ tlsDir = null, repoRoot = REPO_ROOT, extraSans = [], days = 365, force = true } = {}) {
  const { tlsDir: dir, caKeyPath, caCertPath } = ensureClusterCa({ tlsDir });
  const serverKeyPath = path.join(dir, "server.key");
  const serverCertPath = path.join(dir, "server.crt");
  const leafOnlyPath = path.join(dir, "server-leaf.crt");
  const csrPath = path.join(os.tmpdir(), `pc-srv-${process.pid}-${Date.now()}.csr`);
  const cnfPath = path.join(os.tmpdir(), `pc-srv-${process.pid}-${Date.now()}.cnf`);

  const sans = collectClusterSans({ repoRoot, extraSans });
  if (!force && fs.existsSync(serverKeyPath) && fs.existsSync(serverCertPath)) {
    return { tlsDir: dir, caCertPath, serverKeyPath, serverCertPath, sans, issued: false };
  }

  const cnf = [
    "[ req ]",
    "distinguished_name = dn",
    "req_extensions = v3_req",
    "prompt = no",
    "",
    "[ dn ]",
    "C = US",
    "O = Pocket Cloud",
    "CN = pocket-cloud.local",
    "",
    "[ v3_req ]",
    "basicConstraints = CA:FALSE",
    "keyUsage = critical, digitalSignature, keyEncipherment",
    "extendedKeyUsage = serverAuth",
    "subjectAltName = @alt_names",
    "",
    "[ v3_leaf ]",
    "basicConstraints = CA:FALSE",
    "subjectKeyIdentifier = hash",
    "authorityKeyIdentifier = keyid,issuer",
    "keyUsage = critical, digitalSignature, keyEncipherment",
    "extendedKeyUsage = serverAuth",
    "subjectAltName = @alt_names",
    "",
    "[ alt_names ]",
    formatOpenSslSans(sans),
    "",
  ].join("\n");

  try {
    fs.writeFileSync(cnfPath, cnf, { mode: 0o600 });
    execFileSync("openssl", ["genrsa", "-out", serverKeyPath, "2048"], { stdio: "pipe", timeout: 20000 });
    fs.chmodSync(serverKeyPath, 0o600);

    execFileSync(
      "openssl",
      ["req", "-new", "-key", serverKeyPath, "-out", csrPath, "-config", cnfPath],
      { stdio: "pipe", timeout: 15000 }
    );
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        csrPath,
        "-CA",
        caCertPath,
        "-CAkey",
        caKeyPath,
        "-CAcreateserial",
        "-out",
        leafOnlyPath,
        "-days",
        String(Math.min(395, Math.max(30, Number(days) || 365))),
        "-sha256",
        "-extensions",
        "v3_leaf",
        "-extfile",
        cnfPath,
      ],
      { stdio: "pipe", timeout: 20000 }
    );

    const fullchain = fs.readFileSync(leafOnlyPath, "utf8").trim() + "\n" + fs.readFileSync(caCertPath, "utf8").trim() + "\n";
    fs.writeFileSync(serverCertPath, fullchain, { mode: 0o644 });
    fs.writeFileSync(path.join(dir, "sans.json"), JSON.stringify({ updatedAt: new Date().toISOString(), sans }, null, 2) + "\n");
  } finally {
    try { fs.rmSync(csrPath, { force: true }); } catch {}
    try { fs.rmSync(cnfPath, { force: true }); } catch {}
    try { fs.rmSync(leafOnlyPath, { force: true }); } catch {}
  }

  return { tlsDir: dir, caCertPath, serverKeyPath, serverCertPath, sans, issued: true, info: readCertInfo(serverCertPath) };
}

function readCertInfo(certPath) {
  try {
    if (!fs.existsSync(certPath)) return null;
    const out = execFileSync(
      "openssl",
      ["x509", "-in", certPath, "-noout", "-subject", "-issuer", "-dates", "-fingerprint", "-sha256"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    const info = { subject: null, issuer: null, notBefore: null, notAfter: null, fingerprintSha256: null };
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith("subject=")) info.subject = line.slice("subject=".length).trim();
      else if (line.startsWith("issuer=")) info.issuer = line.slice("issuer=".length).trim();
      else if (line.startsWith("notBefore=")) info.notBefore = line.slice("notBefore=".length).trim();
      else if (line.startsWith("notAfter=")) info.notAfter = line.slice("notAfter=".length).trim();
      else if (line.includes("Fingerprint=")) info.fingerprintSha256 = line.split("=").slice(1).join("=").trim();
    }
    return info;
  } catch {
    return null;
  }
}

function deterministicUuid(seed) {
  const h = crypto.createHash("sha256").update(String(seed)).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase();
}

function buildAppleMobileConfig(caCertPem) {
  const b64 = String(caCertPem || "")
    .replace(/-----BEGIN CERTIFICATE-----/g, "")
    .replace(/-----END CERTIFICATE-----/g, "")
    .replace(/\s+/g, "");
  if (!b64) throw new Error("Invalid Root CA PEM");

  const payloadUuid = deterministicUuid("payload:" + b64);
  const profileUuid = deterministicUuid("profile:" + b64);
  const wrapped = b64.match(/.{1,64}/g).join("\n      ");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadCertificateFileName</key>
      <string>pocket-cloud-root-ca.crt</string>
      <key>PayloadContent</key>
      <data>
      ${wrapped}
      </data>
      <key>PayloadDescription</key>
      <string>Installs the Pocket Cloud Local Root CA for offline LAN HTTPS.</string>
      <key>PayloadDisplayName</key>
      <string>Pocket Cloud Local Root CA</string>
      <key>PayloadIdentifier</key>
      <string>com.pocketcloud.ca.root</string>
      <key>PayloadType</key>
      <string>com.apple.security.root</string>
      <key>PayloadUUID</key>
      <string>${payloadUuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>Trusts Pocket Cloud local HTTPS services (pocket-cloud.local, sound-caster, home-hub).</string>
  <key>PayloadDisplayName</key>
  <string>Pocket Cloud Local Root CA</string>
  <key>PayloadIdentifier</key>
  <string>com.pocketcloud.ca.profile</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${profileUuid}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`;
}

async function deployTlsToNodes({ tlsDir = null, nodeId = null } = {}) {
  const dir = getTlsDir(tlsDir);
  const caCertPath = path.join(dir, "root-ca.crt");
  const serverCertPath = path.join(dir, "server.crt");
  const serverKeyPath = path.join(dir, "server.key");
  if (!fs.existsSync(caCertPath) || !fs.existsSync(serverCertPath) || !fs.existsSync(serverKeyPath)) {
    throw new Error("Cluster CA/server certificates not generated yet. Run setup/issue first.");
  }

  const caB64 = fs.readFileSync(caCertPath).toString("base64");
  const certB64 = fs.readFileSync(serverCertPath).toString("base64");
  const keyB64 = fs.readFileSync(serverKeyPath).toString("base64");

  const inv = loadInventory();
  const nodes = nodeId ? [getNode(nodeId)] : (inv.nodes || []);
  const results = [];

  for (const n of nodes) {
    if (!n) continue;
    try {
      await nodeRequest(n, "PUT", "/api/files?path=.cluster/tls/root-ca.crt", {
        content: caB64,
        encoding: "base64",
        mode: "644",
      }, { timeoutMs: 8000 });
      await nodeRequest(n, "PUT", "/api/files?path=.cluster/tls/server.crt", {
        content: certB64,
        encoding: "base64",
        mode: "644",
      }, { timeoutMs: 8000 });
      await nodeRequest(n, "PUT", "/api/files?path=.cluster/tls/server.key", {
        content: keyB64,
        encoding: "base64",
        mode: "600",
      }, { timeoutMs: 8000 });

      const reload = await nodeRequest(n, "POST", "/api/tls/reload", {}, { timeoutMs: 8000 });
      results.push({
        nodeId: n.id,
        ok: Boolean(reload.ok),
        httpsPort: (reload.data && reload.data.httpsPort) || null,
        httpsUrl: (reload.data && reload.data.httpsUrl) || null,
        error: reload.ok ? null : (reload.data && reload.data.error) || `HTTP ${reload.status}`,
      });
    } catch (err) {
      results.push({
        nodeId: n.id,
        ok: false,
        httpsPort: null,
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  return { ok: true, results };
}

async function setupClusterTls({ tlsDir = null, forceCa = false, nodeId = null } = {}) {
  const ca = ensureClusterCa({ tlsDir, force: forceCa });
  const leaf = issueServerCert({ tlsDir: ca.tlsDir, force: true });
  const deployed = await deployTlsToNodes({ tlsDir: ca.tlsDir, nodeId });
  return {
    ok: true,
    tlsDir: ca.tlsDir,
    caCreated: ca.created,
    caInfo: readCertInfo(ca.caCertPath),
    serverInfo: leaf.info,
    sans: leaf.sans,
    deployed: deployed.results,
  };
}

async function getTlsStatus({ tlsDir = null } = {}) {
  const dir = getTlsDir(tlsDir);
  const caCertPath = path.join(dir, "root-ca.crt");
  const serverCertPath = path.join(dir, "server.crt");
  let sans = null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "sans.json"), "utf8"));
    sans = raw.sans || null;
  } catch {}

  const inv = loadInventory();
  const nodeStatuses = [];
  for (const n of inv.nodes || []) {
    try {
      const st = await nodeRequest(n, "GET", "/api/status", null, { timeoutMs: 3000 });
      nodeStatuses.push({
        nodeId: n.id,
        online: Boolean(st.ok),
        httpsPort: st.data ? st.data.httpsPort || null : null,
        httpsUrl: st.data ? st.data.httpsUrl || null : null,
      });
    } catch (err) {
      nodeStatuses.push({ nodeId: n.id, online: false, error: err.message });
    }
  }

  return {
    ok: true,
    tlsDir: dir,
    hasCa: fs.existsSync(caCertPath),
    hasServerCert: fs.existsSync(serverCertPath),
    caCertPath,
    serverCertPath,
    caInfo: readCertInfo(caCertPath),
    serverInfo: readCertInfo(serverCertPath),
    sans,
    nodes: nodeStatuses,
  };
}

module.exports = {
  getTlsDir,
  collectClusterSans,
  ensureClusterCa,
  issueServerCert,
  readCertInfo,
  buildAppleMobileConfig,
  deployTlsToNodes,
  setupClusterTls,
  getTlsStatus,
};
