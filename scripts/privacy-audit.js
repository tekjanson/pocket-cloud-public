#!/usr/bin/env node
"use strict";

/**
 * scripts/privacy-audit.js — Fail-closed public-release privacy & secret scanner.
 *
 * Usage:
 *   node scripts/privacy-audit.js [--root <dir>] [--strict] [--require-denylist] [--json]
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const SCRIPT_REPO_ROOT = path.resolve(__dirname, "..");

const FORBIDDEN_PATH_PATTERNS = [
  { id: "FORBIDDEN_CLUSTER_DIR", re: /(?:^|\/)\.cluster(?:\/|$)/ },
  { id: "FORBIDDEN_CACHE_DIR", re: /(?:^|\/)\.cache(?:\/|$)/ },
  { id: "FORBIDDEN_INVENTORY", re: /(?:^|\/)inventory\/nodes\.(?:json|md)$/ },
  { id: "FORBIDDEN_LOCAL_APPS", re: /(?:^|\/)inventory\/apps\.local\.json$/ },
  { id: "FORBIDDEN_RESULT_JSON", re: /(?:^|\/)result\.json$/ },
  { id: "FORBIDDEN_DENYLIST", re: /(?:^|\/)privacy-denylist\.txt$/ },
  { id: "FORBIDDEN_ENV_FILE", re: /(?:^|\/)\.env(?:\.[^/]+)?$/ },
  { id: "FORBIDDEN_KEY_ARTIFACT", re: /\.(?:apk|jks|keystore|pem|key|crt|p12|pfx)$/i },
  { id: "FORBIDDEN_PY_CACHE", re: /(?:^|\/)__pycache__(?:\/|$)|\.pyc$/i },
  { id: "FORBIDDEN_VAULT_FILE", re: /(?:^|\/)vault\.(?:key|json)$/i },
  { id: "FORBIDDEN_DB_FILE", re: /\.(?:db|sqlite|sqlite3)$/i },
  { id: "FORBIDDEN_SERVICE_ACCOUNT", re: /service-account[^/]*\.json$/i },
];

const FORBIDDEN_PATH_ALLOWLIST = [
  /(?:^|\/)\.env\.example$/i,
];

const SKIP_CONTENT_SCAN_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2",
  ".ttf", ".eot", ".stl", ".bin", ".zip", ".gz", ".tar", ".pdf", ".wav", ".mp3", ".mp4",
]);

const REGEX_SELF_FILES = new Set([
  "scripts/privacy-audit.js",
  "scripts/auto-checkpoint.sh",
]);

const TLS_SELF_ALLOW_FILES = new Set([
  "controller/lib/tls.js",
  "controller/test/tls.test.js",
  "shared/app-kit/test/verify.test.js",
  "apps/sound-caster/test/verify.test.js",
]);

const SECRET_REGEX_RULES = [
  { id: "SECRET_PRIVATE_KEY", re: /BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|DSA\s+)?PRIVATE\s+KEY/g },
  { id: "SECRET_GITHUB_TOKEN", re: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { id: "SECRET_GOOGLE_API_KEY", re: /\bAIzaSy[A-Za-z0-9_-]{20,}\b/g },
  { id: "SECRET_AWS_ACCESS_KEY", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: "SECRET_OPENAI_OR_SK", re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { id: "SECRET_SLACK_TOKEN", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: "SECRET_TAILSCALE_KEY", re: /\btskey-[a-z]+-[A-Za-z0-9_-]{10,}\b/g },
  { id: "SECRET_JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { id: "SECRET_CLUSTER_TOKEN_ASSIGN", re: /\bCLUSTER_TOKEN\s*=\s*["']?[0-9a-fA-F]{32,}["']?/g },
  { id: "SECRET_WIFI_PSK_ASSIGN", re: /(?:^|[^A-Za-z0-9_])psk\s*=\s*["']([^"']{6,})["']/g },
  { id: "REAL_GOOGLE_SHEET_ID", re: /spreadsheets\/d\/([A-Za-z0-9_-]{25,})/g },
];

const PLACEHOLDER_VALUE_RE = /^(?:YOUR_|<[^>]+>|example|changeme|placeholder|test|dummy|fake|redacted|\*{4,})/i;

const ALLOWED_PRIVATE_IPS = new Set([
  "10.0.0.1",
  "192.168.1.254",
  "192.168.80.1",
  "192.168.4.1",
  "192.168.1.1",
  "172.16.0.1",
  "172.16.0.5",
  "172.16.0.107",
]);

const ALLOWED_MAC_PREFIXES = ["02:", "06:", "0a:", "0e:", "00:11:22:", "aa:bb:cc:", "11:22:33:"];
const ALLOWED_EXACT_MACS = new Set(["00:00:00:00:00:00", "ff:ff:ff:ff:ff:ff"]);

const ALLOWED_HOME_NAMES = new Set([
  "user", "pi", "ubuntu", "pocket", "steamheadless",
  "disc", "apps", ".cluster", ".termux", ".config", ".local",
  "bin", "games-vault", "provision.sh", "default",
]);

const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com", "example.org", "example.net",
  "localhost", "pocket-cloud.local", "users.noreply.github.com",
]);

const BENIGN_ENV_VALUES = new Set([
  "127.0.0.1", "0.0.0.0", "localhost", "pocket-cloud", "pocket-cloud.local",
  "android-cluster", "Pocket Cloud",
  "true", "false", "auto", "manual",
  "production", "development", "/dev/ttyUSB0", "/dev/ttyACM0",
  "http://127.0.0.1:8080", "http://127.0.0.1:8123", "http://127.0.0.1:5000",
  "America/New_York", "192.168.1.1",
]);

function parseArgs(argv) {
  const opts = {
    root: SCRIPT_REPO_ROOT,
    strict: false,
    requireDenylist: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--root" && argv[i + 1]) {
      opts.root = path.resolve(argv[++i]);
    } else if (a === "--strict") {
      opts.strict = true;
    } else if (a === "--require-denylist") {
      opts.requireDenylist = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--help" || a === "-h") {
      console.log("Usage: node scripts/privacy-audit.js [--root <dir>] [--strict] [--require-denylist] [--json]");
      process.exit(0);
    } else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function collectFiles(rootDir, violations = []) {
  const gitDir = path.join(rootDir, ".git");
  if (fs.existsSync(gitDir)) {
    const raw = execFileSync("git", ["-C", rootDir, "ls-files", "-co", "--exclude-standard", "-z"], {
      encoding: "buffer",
      maxBuffer: 32 * 1024 * 1024,
    });
    return raw
      .toString("utf8")
      .split("\0")
      .filter((f) => f && fs.existsSync(path.join(rootDir, f)))
      .sort();
  }
  const files = [];
  const absRoot = path.resolve(rootDir);
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === ".git") continue;
      const abs = path.join(dir, ent.name);
      const rel = path.relative(rootDir, abs).split(path.sep).join("/");
      if (ent.isSymbolicLink()) {
        let resolved = "";
        try {
          resolved = fs.realpathSync(abs);
        } catch {
          addViolation(violations, { rule: "BROKEN_SYMLINK", file: rel, detail: "Broken symlink in exported tree" });
          continue;
        }
        if (resolved !== absRoot && !resolved.startsWith(absRoot + path.sep)) {
          addViolation(violations, { rule: "OUTSIDE_SYMLINK", file: rel, detail: "Symlink resolves outside audited root" });
        }
        continue;
      }
      if (ent.isDirectory()) {
        files.push(rel);
        walk(abs);
      } else if (ent.isFile()) {
        files.push(rel);
      }
    }
  }
  walk(rootDir);
  return files.sort();
}

function loadDenylist() {
  const realHome = process.env.POCKET_CLOUD_REAL_HOME || os.homedir();
  const denyFile = path.join(realHome, ".cluster", "privacy-denylist.txt");
  if (!fs.existsSync(denyFile)) {
    return { path: denyFile, terms: [], exists: false };
  }
  const raw = fs.readFileSync(denyFile, "utf8");
  const terms = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const compiled = terms.map((term) => {
    const shortAlpha = term.length <= 6 && /^[A-Za-z]+$/.test(term);
    return {
      term,
      lower: term.toLowerCase(),
      wordRe: shortAlpha ? new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i") : null,
    };
  });
  return { path: denyFile, terms: compiled, exists: true };
}

function loadLiveSecrets(scanRoot) {
  const realHome = process.env.POCKET_CLOUD_REAL_HOME || os.homedir();
  const candidateEnvFiles = [
    path.join(realHome, ".cluster", "cluster.env"),
    path.join(realHome, ".cluster", "site-config.env"),
    path.join(realHome, ".cluster", "node.env"),
    path.join(realHome, ".cluster", "cloudflare.env"),
    path.join(SCRIPT_REPO_ROOT, ".cluster", "cluster.env"),
    path.join(SCRIPT_REPO_ROOT, ".cluster", "site-config.env"),
    path.join(SCRIPT_REPO_ROOT, ".cluster", "node.env"),
    path.join(scanRoot, ".cluster", "cluster.env"),
    path.join(scanRoot, ".cluster", "site-config.env"),
    path.join(scanRoot, ".cluster", "node.env"),
  ];
  const candidatePassFiles = [
    path.join(realHome, ".cluster", "vault-passphrase"),
    path.join(realHome, ".cluster", "vault.key"),
    path.join(realHome, ".cloudflared", "token"),
    path.join(SCRIPT_REPO_ROOT, ".cluster", "vault-passphrase"),
    path.join(SCRIPT_REPO_ROOT, ".cluster", "vault.key"),
    path.join(scanRoot, ".cluster", "vault-passphrase"),
    path.join(scanRoot, ".cluster", "vault.key"),
  ];
  const candidateJsonFiles = [
    { path: path.join(realHome, ".cluster", "auth-config.json"), allKeys: true },
    { path: path.join(realHome, ".cluster", "remote-auth.json"), allKeys: true },
    { path: path.join(realHome, ".cluster", "google-smarthome.json"), allKeys: true },
    { path: path.join(realHome, ".cluster", "google-homegraph-sa.json"), allKeys: true },
    { path: path.join(realHome, ".cluster", "agy-prefs.json"), allKeys: true },
    { path: path.join(realHome, ".cluster", "cad-studio", "printers.json"), allKeys: true },
    { path: path.join(realHome, ".cluster", "site-config.json"), allKeys: false },
  ];

  const seenFiles = new Set();
  const secretsByVal = new Map();

  function addSecret(key, val) {
    let clean = String(val || "").trim();
    if ((clean.startsWith("\"") && clean.endsWith("\"")) || (clean.startsWith("'") && clean.endsWith("'"))) {
      clean = clean.slice(1, -1);
    }
    if (!clean || clean.length < 8) return;
    if (BENIGN_ENV_VALUES.has(clean)) return;
    if (PLACEHOLDER_VALUE_RE.test(clean)) return;
    if (!secretsByVal.has(clean)) {
      secretsByVal.set(clean, key);
    }
  }

  for (const envPath of candidateEnvFiles) {
    const resolved = path.resolve(envPath);
    if (seenFiles.has(resolved) || !fs.existsSync(resolved)) continue;
    seenFiles.add(resolved);
    let raw = "";
    try {
      raw = fs.readFileSync(resolved, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq <= 0) continue;
      const key = t.slice(0, eq).replace(/^export\s+/, "").trim();
      if (!/(?:TOKEN|SECRET|PASS|KEY|PIN|SSID|PSK|HOST|IP|USER|EMAIL|URL|SERIAL|ADDR|AUTH|BROKER|SHEET)/i.test(key)) {
        continue;
      }
      const val = t.slice(eq + 1).trim();
      addSecret(key, val);
    }
  }

  for (const passPath of candidatePassFiles) {
    const resolved = path.resolve(passPath);
    if (seenFiles.has(resolved) || !fs.existsSync(resolved)) continue;
    seenFiles.add(resolved);
    try {
      const val = fs.readFileSync(resolved, "utf8").trim();
      addSecret(path.basename(resolved).toUpperCase(), val);
    } catch {
      continue;
    }
  }

  const SITE_SENSITIVE_KEY_RE = /^(?:ownerName|wifiSsid|gamepadDeviceName|energyTopic|nurseryCamera|featuredRoomCamera|applianceKeywords|extraProtectedWords|endpoints)$/i;
  const GENERIC_SECRET_KEY_RE = /token|secret|pass|hash|pin|accesscode|serial|auth|webhook|ssid|apikey|api_key/i;

  function scanJsonSecrets(obj, keyName, allKeys, underSensitiveSiteKey = false) {
    if (typeof obj === "string") {
      if (allKeys ? GENERIC_SECRET_KEY_RE.test(keyName) : underSensitiveSiteKey) {
        addSecret(`JSON:${keyName}`, obj);
      }
      return;
    }
    if (Array.isArray(obj)) {
      for (const item of obj) scanJsonSecrets(item, keyName, allKeys, underSensitiveSiteKey);
      return;
    }
    if (obj && typeof obj === "object") {
      for (const [k, v] of Object.entries(obj)) {
        const sensitive = underSensitiveSiteKey || SITE_SENSITIVE_KEY_RE.test(k);
        scanJsonSecrets(v, k, allKeys, sensitive);
      }
    }
  }

  for (const jf of candidateJsonFiles) {
    const resolved = path.resolve(jf.path);
    if (seenFiles.has(resolved) || !fs.existsSync(resolved)) continue;
    seenFiles.add(resolved);
    try {
      const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
      scanJsonSecrets(parsed, path.basename(resolved), jf.allKeys, false);
    } catch {}
  }

  return Array.from(secretsByVal.entries()).map(([value, key]) => ({ key, value }));
}

function findLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function addViolation(list, { rule, file, line = 1, detail }) {
  list.push({ rule, file, line, detail });
}

function scanPathRules(relPath, denylistTerms, violations) {
  const allowed = FORBIDDEN_PATH_ALLOWLIST.some((re) => re.test(relPath));
  if (!allowed) {
    for (const rule of FORBIDDEN_PATH_PATTERNS) {
      if (rule.re.test(relPath)) {
        addViolation(violations, {
          rule: rule.id,
          file: relPath,
          detail: `Forbidden path matches ${rule.id}`,
        });
      }
    }
  }
  const relLow = relPath.toLowerCase();
  for (const item of denylistTerms) {
    const hit = item.wordRe ? item.wordRe.test(relPath) : relLow.includes(item.lower);
    if (hit) {
      addViolation(violations, {
        rule: "DENYLIST_PATH",
        file: relPath,
        detail: `Path matches denylist term '${item.term}'`,
      });
    }
  }
}

function scanContentRules(relPath, text, { denylistTerms, liveSecrets }, violations) {
  const lower = text.toLowerCase();
  const isSelfRegexFile = REGEX_SELF_FILES.has(relPath);
  const isTlsAllowFile = TLS_SELF_ALLOW_FILES.has(relPath);

  // 1. Live secrets from local cluster env/vault (never print secret values)
  for (const sec of liveSecrets) {
    const idx = text.indexOf(sec.value);
    if (idx !== -1) {
      addViolation(violations, {
        rule: "LIVE_SECRET",
        file: relPath,
        line: findLineNumber(text, idx),
        detail: `Literal value matching LIVE_SECRET(${sec.key}) detected`,
      });
    }
  }

  // 2. Canary denylist terms (mask canonical pocket-cloud* GitHub repo URLs so README repo links stay allowed)
  const denylistText = text.replace(
    /(?:https?:\/\/github\.com\/|git@github\.com:)[^/\s:)]+\/(?:pocket-cloud(?:-[A-Za-z0-9._-]+)?|Waymark|blink-the-end)(?:\.git)?/gi,
    (m) => " ".repeat(m.length)
  );
  const denylistLower = denylistText.toLowerCase();
  for (const item of denylistTerms) {
    if (item.wordRe) {
      const m = item.wordRe.exec(denylistText);
      if (m) {
        addViolation(violations, {
          rule: "DENYLIST_TERM",
          file: relPath,
          line: findLineNumber(text, m.index),
          detail: `Matched denylist term '${item.term}'`,
        });
      }
    } else {
      const idx = denylistLower.indexOf(item.lower);
      if (idx !== -1) {
        addViolation(violations, {
          rule: "DENYLIST_TERM",
          file: relPath,
          line: findLineNumber(text, idx),
          detail: `Matched denylist term '${item.term}'`,
        });
      }
    }
  }

  // 3. Secret content regexes (global /g loop so early placeholders cannot hide later secrets)
  if (!isSelfRegexFile) {
    for (const sr of SECRET_REGEX_RULES) {
      if (sr.id === "SECRET_PRIVATE_KEY" && isTlsAllowFile) continue;
      const gRe = new RegExp(sr.re.source, sr.re.flags.includes("g") ? sr.re.flags : `${sr.re.flags}g`);
      let sm;
      while ((sm = gRe.exec(text)) !== null) {
        if ((sr.id === "SECRET_WIFI_PSK_ASSIGN" || sr.id === "REAL_GOOGLE_SHEET_ID") && PLACEHOLDER_VALUE_RE.test(sm[1] || "")) {
          continue;
        }
        if (sr.id === "SECRET_AWS_ACCESS_KEY" && sm[0] === "AKIAIOSFODNN7EXAMPLE") {
          continue;
        }
        addViolation(violations, {
          rule: sr.id,
          file: relPath,
          line: findLineNumber(text, sm.index),
          detail: `Secret pattern matched (${sr.id})`,
        });
      }
    }
  }

  // 4. Private LAN, 10/8, Tailscale IPv4s & IPv6 fingerprints
  const lanIpRe = /\b(?:192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g;
  let m;
  while ((m = lanIpRe.exec(text)) !== null) {
    if (!ALLOWED_PRIVATE_IPS.has(m[0])) {
      addViolation(violations, {
        rule: "PRIVATE_LAN_IP",
        file: relPath,
        line: findLineNumber(text, m.index),
        detail: `Disallowed private LAN IP '${m[0]}' (use RFC 5737 192.0.2.x or site-config)`,
      });
    }
  }

  const tsIpRe = /\b100\.(?:64\.[1-9]\d{0,2}|(?:6[5-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3})\.\d{1,3}\b/g;
  while ((m = tsIpRe.exec(text)) !== null) {
    addViolation(violations, {
      rule: "REAL_TAILSCALE_IP",
      file: relPath,
      line: findLineNumber(text, m.index),
      detail: `Disallowed real Tailscale CGNAT IP '${m[0]}' (use 100.64.0.x in examples/tests)`,
    });
  }

  const ipv6Re = /\b(?:fe80:[0-9a-f:]*ff:fe[0-9a-f:]+|fd7a:115c:a1e0:[0-9a-f:]+)\b/gi;
  while ((m = ipv6Re.exec(text)) !== null) {
    if (m[0].toLowerCase() === "fe80::200:ff:fe00:1") continue;
    addViolation(violations, {
      rule: "REAL_IPV6_FINGERPRINT",
      file: relPath,
      line: findLineNumber(text, m.index),
      detail: `Disallowed IPv6 EUI-64/Tailscale address '${m[0]}'`,
    });
  }

  // 5. Real OUI MAC addresses (1-2 hex octets, colon or hyphen separated)
  const macRe = /\b(?:[0-9a-fA-F]{1,2}[:-]){5}[0-9a-fA-F]{1,2}\b/g;
  while ((m = macRe.exec(text)) !== null) {
    const mac = m[0]
      .toLowerCase()
      .replace(/-/g, ":")
      .split(":")
      .map((oct) => oct.padStart(2, "0"))
      .join(":");
    const ok = ALLOWED_EXACT_MACS.has(mac) || ALLOWED_MAC_PREFIXES.some((p) => mac.startsWith(p));
    if (!ok) {
      addViolation(violations, {
        rule: "REAL_MAC_ADDRESS",
        file: relPath,
        line: findLineNumber(text, m.index),
        detail: `Non-synthetic MAC address '${m[0]}' (use 02:... or aa:bb:cc:...)`,
      });
    }
  }

  // 6. Personal /home/<user> or /Users/<user> paths (skip Termux .../files/home/...)
  const homePathRe = /(?:^|[^A-Za-z0-9_./-])\/(?:home|Users)\/([A-Za-z0-9._-]+)/g;
  while ((m = homePathRe.exec(text)) !== null) {
    const matchStart = m.index + (m[0].startsWith("/") ? 0 : 1);
    const prefix = text.slice(Math.max(0, matchStart - 16), matchStart);
    if (/files$/.test(prefix)) continue;
    const uname = m[1];
    if (!ALLOWED_HOME_NAMES.has(uname)) {
      addViolation(violations, {
        rule: "PERSONAL_HOME_PATH",
        file: relPath,
        line: findLineNumber(text, matchStart),
        detail: `Disallowed local home path for user '${uname}'`,
      });
    }
  }

  // 7. Non-example emails
  const emailRe = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
  while ((m = emailRe.exec(text)) !== null) {
    const domain = String(m[1] || "").toLowerCase().replace(/\.json$/, "");
    if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
      addViolation(violations, {
        rule: "REAL_EMAIL",
        file: relPath,
        line: findLineNumber(text, m.index),
        detail: `Disallowed email domain '@${domain}' (use @example.com)`,
      });
    }
  }

  // 8. Unresolved merge conflict markers
  if (!isSelfRegexFile) {
    const conflictRe = /^(?:<<<<<<<\s|=======\s*$|>>>>>>>\s)/m;
    const cm = conflictRe.exec(text);
    if (cm) {
      addViolation(violations, {
        rule: "MERGE_CONFLICT",
        file: relPath,
        line: findLineNumber(text, cm.index),
        detail: "Unresolved merge conflict marker detected",
      });
    }
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.root)) {
    console.error(`Audit root does not exist: ${opts.root}`);
    process.exit(2);
  }

  const violations = [];
  const denylist = loadDenylist();
  if (opts.requireDenylist && (!denylist.exists || denylist.terms.length === 0)) {
    addViolation(violations, {
      rule: "MISSING_DENYLIST",
      file: denylist.path,
      detail: "Canary privacy denylist is missing or empty while --require-denylist is set",
    });
  }

  if (opts.strict && !fs.existsSync(path.join(opts.root, "LICENSE"))) {
    addViolation(violations, {
      rule: "MISSING_LICENSE",
      file: "LICENSE",
      detail: "Root LICENSE file is required for public release",
    });
  }

  const liveSecrets = loadLiveSecrets(opts.root);
  const files = collectFiles(opts.root, violations);

  for (const relPath of files) {
    scanPathRules(relPath, denylist.terms, violations);
    const absPath = path.join(opts.root, relPath);
    let stat;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    const ext = path.extname(relPath).toLowerCase();
    if (SKIP_CONTENT_SCAN_EXTS.has(ext) || stat.size > 4 * 1024 * 1024) continue;
    let buf;
    try {
      buf = fs.readFileSync(absPath);
    } catch {
      continue;
    }
    if (isBinaryBuffer(buf)) continue;
    const text = buf.toString("utf8");
    scanContentRules(relPath, text, { denylistTerms: denylist.terms, liveSecrets }, violations);
  }

  const ok = violations.length === 0;
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok,
          root: opts.root,
          filesScanned: files.length,
          denylistTerms: denylist.terms.length,
          liveSecretsLoaded: liveSecrets.length,
          violationCount: violations.length,
          violations,
        },
        null,
        2
      )
    );
  } else {
    if (ok) {
      console.log(
        `[privacy-audit] PASS: ${files.length} files scanned (${denylist.terms.length} denylist terms, ${liveSecrets.length} live secrets cross-checked), 0 violations.`
      );
    } else {
      console.error(
        `[privacy-audit] FAIL: ${violations.length} violation(s) across ${files.length} files:`
      );
      for (const v of violations.slice(0, 100)) {
        console.error(`  - [${v.rule}] ${v.file}:${v.line} — ${v.detail}`);
      }
      if (violations.length > 100) {
        console.error(`  ... and ${violations.length - 100} more`);
      }
    }
  }

  if (!ok) {
    process.exit(1);
  }
}

main();
