"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const LPASS_FIELD_SEP = "\x1f";
const LPASS_LS_FORMAT = [
  "%ai",
  "%an",
  "%as",
  "%ag",
  "%al",
  "%au",
].join(LPASS_FIELD_SEP);

const VALID_SYNC_MODES = new Set(["auto", "now", "no"]);

function isExecutableFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the `lpass` CLI binary without shell invocation.
 */
function findLpassBinary(customBin = null) {
  if (customBin) {
    const clean = String(customBin).trim();
    return isExecutableFile(clean) ? clean : null;
  }

  const candidates = [];
  if (process.env.LPASS_BIN) candidates.push(String(process.env.LPASS_BIN).trim());

  const home = os.homedir();
  candidates.push(
    path.join(home, ".local", "bin", "lpass"),
    "/usr/local/bin/lpass",
    "/usr/bin/lpass"
  );

  for (const cand of candidates) {
    if (cand && isExecutableFile(cand)) return cand;
  }

  const pathDirs = String(process.env.PATH || "")
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, "lpass");
    if (isExecutableFile(full)) return full;
  }
  return null;
}

function normalizeFolderPath(folder) {
  return String(folder || "")
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
}

/**
 * Check whether an entry's group/folder falls within an allowed folder prefix.
 */
function matchesFolder(group, folder) {
  const normFolder = normalizeFolderPath(folder);
  if (!normFolder) return true;
  const normGroup = normalizeFolderPath(group);
  if (!normGroup) return false;
  return normGroup === normFolder || normGroup.startsWith(normFolder + "/");
}

function buildGroupPath(share, group) {
  const s = String(share || "").trim().replace(/^\/+|\/+$/g, "");
  const g = String(group || "").trim().replace(/^\/+|\/+$/g, "");
  if (s && g) {
    if (g === s || g.startsWith(s + "/")) return g;
    return `${s}/${g}`;
  }
  return s || g || "";
}

/**
 * Parse `lpass ls --format=...` output into strictly LLM-safe metadata (no usernames/passwords).
 */
function parseLpassListOutput(stdout, { inferServiceId = null, folder = "" } = {}) {
  const lines = String(stdout || "").split(/\r?\n/);
  const entries = [];
  for (const line of lines) {
    if (!line || !line.trim()) continue;
    const parts = line.split(LPASS_FIELD_SEP);
    if (parts.length < 2) continue;

    const id = String(parts[0] || "").trim();
    const site = String(parts[1] || "").trim();
    const share = String(parts[2] || "").trim();
    const group = String(parts[3] || "").trim();
    const url = String(parts[4] || "").trim();
    const rawUsername = String(parts[5] || "").trim();
    const category = buildGroupPath(share, group);

    if (!id && !site) continue;
    if (!matchesFolder(category, folder)) continue;

    const serviceId = typeof inferServiceId === "function"
      ? inferServiceId({ site, url, notes: "" })
      : null;

    entries.push({
      id,
      rowNumber: null,
      site: site || id,
      serviceId,
      category,
      url,
      hasUsername: Boolean(rawUsername),
      hasPassword: true,
      usernameEncrypted: true,
      passwordEncrypted: true,
      canDecrypt: true,
      source: "lastpass",
    });
  }
  return entries;
}

function defaultExecFile(bin, args, options) {
  return new Promise((resolve) => {
    execFile(bin, args, options, (err, stdout, stderr) => {
      let exitCode = 0;
      if (err) {
        exitCode = typeof err.code === "number" ? err.code : 1;
      }
      resolve({
        ok: !err,
        exitCode,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
        error: err || null,
      });
    });
  });
}

function normalizeSyncMode(sync) {
  const s = String(sync || "auto").trim().toLowerCase();
  return VALID_SYNC_MODES.has(s) ? s : "auto";
}

function classifyLpassError(res, actionLabel) {
  const msg = String(res.stderr || res.stdout || (res.error && res.error.message) || "").trim();
  const lower = msg.toLowerCase();
  if (lower.includes("not logged in") || lower.includes("could not find decryption key") || lower.includes("login")) {
    return Object.assign(
      new Error("LastPass CLI is not logged in (run 'lpass login <email>' in your terminal)"),
      { statusCode: 401 }
    );
  }
  if (res.error && res.error.killed) {
    return Object.assign(
      new Error(`LastPass CLI timed out during ${actionLabel}`),
      { statusCode: 504 }
    );
  }
  return Object.assign(
    new Error(`LastPass CLI ${actionLabel} failed${msg ? `: ${msg}` : ""}`),
    { statusCode: 502 }
  );
}

/**
 * Create a read-only, non-interactive LastPass CLI (`lpass`) client.
 * Never exposes emails, usernames, session tokens, or passwords in metadata methods.
 */
function createLastPassClient(opts = {}) {
  const customBinary = opts.binary || null;
  const defaultFolder = String(opts.folder || "").trim();
  const defaultSync = normalizeSyncMode(opts.sync);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 15000;
  const execFileFn = opts.execFileFn || defaultExecFile;
  const inferServiceId = typeof opts.inferServiceId === "function" ? opts.inferServiceId : null;

  function resolveBinary() {
    return findLpassBinary(customBinary);
  }

  async function runLpass(args) {
    const bin = resolveBinary();
    if (!bin) {
      throw Object.assign(
        new Error("LastPass CLI (lpass) binary not found on PATH or ~/.local/bin/lpass"),
        { statusCode: 503 }
      );
    }
    const env = {
      ...process.env,
      LPASS_DISABLE_PINENTRY: "1",
    };
    const res = await execFileFn(bin, args, {
      env,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { bin, ...res };
  }

  /**
   * Return strictly non-secret installation & session status (no email or credentials).
   */
  async function getStatus() {
    const bin = resolveBinary();
    if (!bin) {
      return {
        installed: false,
        binaryPath: null,
        version: null,
        loggedIn: false,
        error: null,
      };
    }

    let version = null;
    try {
      const verRes = await runLpass(["--version"]);
      if (verRes.ok) {
        const rawVer = verRes.stdout.trim().split(/\r?\n/)[0] || "";
        version = rawVer.replace(/^LastPass CLI\s+v?/i, "").trim() || rawVer;
      }
    } catch {}

    try {
      const stRes = await runLpass(["status", "-q"]);
      return {
        installed: true,
        binaryPath: bin,
        version,
        loggedIn: Boolean(stRes.ok && stRes.exitCode === 0),
        error: null,
      };
    } catch (err) {
      return {
        installed: true,
        binaryPath: bin,
        version,
        loggedIn: false,
        error: err.message,
      };
    }
  }

  /**
   * List LastPass vault entries as LLM-safe metadata only (never reads passwords).
   */
  async function listEntries(callOpts = {}) {
    const folder = callOpts.folder !== undefined ? String(callOpts.folder || "").trim() : defaultFolder;
    const sync = normalizeSyncMode(callOpts.sync !== undefined ? callOpts.sync : defaultSync);

    const status = await getStatus();
    if (!status.installed) {
      throw Object.assign(new Error("LastPass CLI (lpass) is not installed"), { statusCode: 503 });
    }
    if (!status.loggedIn) {
      throw Object.assign(
        new Error("LastPass CLI is not logged in (run 'lpass login <email>' in your terminal)"),
        { statusCode: 401 }
      );
    }

    const res = await runLpass(["ls", `--sync=${sync}`, "--color=never", `--format=${LPASS_LS_FORMAT}`]);
    if (!res.ok) {
      throw classifyLpassError(res, "ls");
    }
    return parseLpassListOutput(res.stdout, { inferServiceId, folder });
  }

  /**
   * Runtime-only credential resolution via `lpass show --json -- <id>`.
   */
  async function resolveSecret(query, callOpts = {}) {
    const rawQuery = String(query || "").trim();
    const q = rawQuery.toLowerCase();
    if (!q) {
      throw Object.assign(new Error("Missing site, serviceId, or entry ID"), { statusCode: 400 });
    }

    const folder = callOpts.folder !== undefined ? String(callOpts.folder || "").trim() : defaultFolder;
    const sync = normalizeSyncMode(callOpts.sync !== undefined ? callOpts.sync : defaultSync);
    const entries = await listEntries({ folder, sync });

    const match =
      entries.find((e) => e.id && e.id.toLowerCase() === q) ||
      entries.find((e) => e.serviceId && e.serviceId.toLowerCase() === q) ||
      entries.find((e) => e.site.toLowerCase() === q) ||
      entries.find((e) => e.site.toLowerCase().includes(q) || e.url.toLowerCase().includes(q));

    if (!match) {
      const scopeHint = folder ? ` within folder '${folder}'` : "";
      throw Object.assign(
        new Error(`No LastPass vault entry matching '${rawQuery}' found${scopeHint}`),
        { statusCode: 404 }
      );
    }

    const targetId = match.id || match.site;
    const res = await runLpass(["show", `--sync=${sync}`, "--color=never", "--json", "--", targetId]);
    if (!res.ok) {
      throw classifyLpassError(res, "show");
    }

    let parsed;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      throw Object.assign(new Error("LastPass CLI returned invalid JSON from show"), { statusCode: 502 });
    }

    const item = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!item || typeof item !== "object") {
      throw Object.assign(new Error(`LastPass entry '${targetId}' returned empty result`), { statusCode: 404 });
    }

    const itemGroup = String(item.group || match.category || "").trim();
    if (!matchesFolder(itemGroup, folder)) {
      throw Object.assign(
        new Error(`LastPass entry '${rawQuery}' is outside allowed folder '${folder}'`),
        { statusCode: 404 }
      );
    }

    return {
      id: String(item.id || match.id || ""),
      site: String(item.name || match.site || ""),
      serviceId: match.serviceId,
      username: String(item.username || ""),
      password: String(item.password || ""),
      url: String(item.url || match.url || ""),
      category: itemGroup,
      notes: String(item.note || ""),
      source: "lastpass",
    };
  }

  return {
    getStatus,
    listEntries,
    resolveSecret,
  };
}

module.exports = {
  LPASS_FIELD_SEP,
  LPASS_LS_FORMAT,
  findLpassBinary,
  matchesFolder,
  buildGroupPath,
  parseLpassListOutput,
  createLastPassClient,
};
