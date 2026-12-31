"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  isEncrypted,
  encryptCell,
  decryptCell,
  generateVaultPassphrase,
  keyFingerprint,
} = require("./crypto");
const { createSheetsClient } = require("./sheets-client");
const { createLastPassClient } = require("./lastpass-client");

const SERVICE_SYNONYMS = {
  netflix: ["netflix"],
  youtube: ["youtube", "google"],
  disney: ["disney", "disney+", "disneyplus"],
  max: ["max", "hbo", "hbomax", "hbo max"],
  prime: ["prime", "prime video", "primevideo", "amazon"],
};

function defaultClusterDir() {
  return path.join(os.homedir(), ".cluster");
}

function findColumns(headers = []) {
  const lower = headers.map((h) => String(h || "").trim().toLowerCase());
  const findIdx = (patterns, fallback) => {
    const idx = lower.findIndex((h) => patterns.some((re) => re.test(h)));
    return idx >= 0 ? idx : fallback;
  };
  return {
    site: findIdx([/^(site|service|website|domain|app|account|platform)/], 0),
    username: findIdx([/^(user.?name|login|email|user|id)/], 1),
    password: findIdx([/^(password|passwd|secret|credential|pass)/], 2),
    url: findIdx([/^(url|link|web|address|href)/], 3),
    category: findIdx([/^(category|type|group|folder|tag)/], 4),
    notes: findIdx([/^(notes?|comment|detail|info|description)/], 5),
  };
}

function inferServiceId({ site, url, notes }) {
  const noteStr = String(notes || "");
  const explicit = noteStr.match(/service\s*=\s*([a-z0-9_-]+)/i);
  if (explicit) return explicit[1].toLowerCase();

  const hay = `${site || ""} ${url || ""}`.toLowerCase();
  for (const [svcId, terms] of Object.entries(SERVICE_SYNONYMS)) {
    if (terms.some((t) => hay.includes(t))) return svcId;
  }
  return null;
}

function colLetter(idx) {
  let n = idx + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function normalizeLastPassConfig(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: Boolean(obj.enabled),
    folder: String(obj.folder || "").trim(),
    sync: ["auto", "now", "no"].includes(obj.sync) ? obj.sync : "auto",
    binary: String(obj.binary || "").trim() || null,
  };
}

function resolveProviders(cfg) {
  if (!cfg || typeof cfg !== "object") return [];
  const hasWaymark = Boolean(cfg.sheetId);
  const lp = normalizeLastPassConfig(cfg.lastpass);
  const hasLastPass = lp.enabled;

  if (Array.isArray(cfg.providers) && cfg.providers.length > 0) {
    const out = [];
    for (const p of cfg.providers) {
      if (p === "waymark" && hasWaymark && !out.includes("waymark")) out.push("waymark");
      if (p === "lastpass" && hasLastPass && !out.includes("lastpass")) out.push("lastpass");
    }
    if (out.length > 0) return out;
  }

  const defaults = [];
  if (hasWaymark) defaults.push("waymark");
  if (hasLastPass) defaults.push("lastpass");
  return defaults;
}

/**
 * Create an air-gapped Pocket Cloud secret vault client backed by Waymark + local vault.key
 * and optional LastPass CLI (`lpass`).
 */
function createVaultClient(opts = {}) {
  const clusterDir = opts.clusterDir || defaultClusterDir();
  const configPath = opts.configPath || path.join(clusterDir, "vault.json");
  const keyPath = opts.keyPath || path.join(clusterDir, "vault.key");
  const sheets = opts.sheetsClient || createSheetsClient({ serviceAccountPath: opts.serviceAccountPath });

  function readRawConfig() {
    try {
      if (!fs.existsSync(configPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeRawConfig(next) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    try { fs.chmodSync(configPath, 0o600); } catch {}
    return next;
  }

  function getConfig() {
    const parsed = readRawConfig();
    if (!parsed) return null;
    const lp = normalizeLastPassConfig(parsed.lastpass);
    return parsed.sheetId || lp.enabled ? parsed : null;
  }

  function getLastPassClient(cfgOverride = null) {
    const cfg = cfgOverride || readRawConfig() || {};
    const lp = normalizeLastPassConfig(cfg.lastpass);
    if (opts.lastpassClient) return opts.lastpassClient;
    return createLastPassClient({
      binary: lp.binary,
      folder: lp.folder,
      sync: lp.sync,
      inferServiceId,
    });
  }

  function saveConfig(cfg) {
    if (!cfg || !cfg.sheetId) {
      throw new Error("sheetId is required in vault config");
    }
    const existing = readRawConfig() || {};
    const next = {
      sheetId: String(cfg.sheetId).trim(),
      sheetUrl: String(cfg.sheetUrl || "").trim() || null,
      range: String(cfg.range || "A1:F200").trim(),
      createdAt: cfg.createdAt || existing.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (existing.lastpass) {
      next.lastpass = normalizeLastPassConfig(existing.lastpass);
    }
    if (Array.isArray(existing.providers) && existing.providers.length > 0) {
      next.providers = resolveProviders({ ...next, providers: existing.providers });
    } else if (next.lastpass && next.lastpass.enabled) {
      next.providers = ["waymark", "lastpass"];
    }
    return writeRawConfig(next);
  }

  function saveLastPassConfig({ enabled, folder, sync, binary, priority, only } = {}) {
    const existing = readRawConfig() || {};
    const prevLp = normalizeLastPassConfig(existing.lastpass);
    const nextLp = normalizeLastPassConfig({
      enabled: enabled !== undefined ? Boolean(enabled) : prevLp.enabled,
      folder: folder !== undefined ? folder : prevLp.folder,
      sync: sync !== undefined ? sync : prevLp.sync,
      binary: binary !== undefined ? binary : prevLp.binary,
    });

    const hasWaymark = Boolean(existing.sheetId);
    let providers;
    if (!nextLp.enabled) {
      providers = hasWaymark ? ["waymark"] : [];
    } else if (only) {
      providers = ["lastpass"];
    } else if (priority === "first") {
      providers = hasWaymark ? ["lastpass", "waymark"] : ["lastpass"];
    } else if (priority === "fallback") {
      providers = hasWaymark ? ["waymark", "lastpass"] : ["lastpass"];
    } else if (Array.isArray(existing.providers) && existing.providers.includes("lastpass")) {
      providers = resolveProviders({ ...existing, lastpass: nextLp });
    } else {
      providers = hasWaymark ? ["waymark", "lastpass"] : ["lastpass"];
    }

    const next = {
      ...existing,
      lastpass: nextLp,
      providers,
      createdAt: existing.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    return writeRawConfig(next);
  }

  function readLocalKey() {
    try {
      if (!fs.existsSync(keyPath)) return null;
      const raw = fs.readFileSync(keyPath, "utf8").trim();
      return raw || null;
    } catch {
      return null;
    }
  }

  function writeLocalKey(passphrase) {
    const clean = String(passphrase || "").trim();
    if (!clean) throw new Error("Passphrase cannot be empty");
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, clean + "\n", { mode: 0o600 });
    try { fs.chmodSync(keyPath, 0o600); } catch {}
    return {
      keyPath,
      fingerprint: keyFingerprint(clean),
    };
  }

  function ensureLocalKey() {
    const existing = readLocalKey();
    if (existing) {
      return {
        created: false,
        keyPath,
        fingerprint: keyFingerprint(existing),
      };
    }
    const generated = generateVaultPassphrase();
    const res = writeLocalKey(generated);
    return {
      created: true,
      keyPath: res.keyPath,
      fingerprint: res.fingerprint,
    };
  }

  async function fetchParsedRows() {
    const cfg = getConfig();
    if (!cfg || !cfg.sheetId) {
      throw Object.assign(new Error("Waymark vault is not initialized (run clusterctl secrets init)"), { statusCode: 404 });
    }
    const values = await sheets.getValues(cfg.sheetId, cfg.range || "A1:F200");
    const headers = Array.isArray(values[0]) ? values[0] : [];
    const cols = findColumns(headers);
    const entries = [];
    for (let r = 1; r < values.length; r += 1) {
      const row = Array.isArray(values[r]) ? values[r] : [];
      const site = String(row[cols.site] || "").trim();
      const username = String(row[cols.username] || "").trim();
      const password = String(row[cols.password] || "").trim();
      const url = String(row[cols.url] || "").trim();
      const category = String(row[cols.category] || "").trim();
      const notes = String(row[cols.notes] || "").trim();
      if (!site && !username && !password && !url) continue;
      entries.push({
        rowNumber: r + 1,
        site,
        serviceId: inferServiceId({ site, url, notes }),
        usernameRaw: username,
        passwordRaw: password,
        url,
        category,
        notes,
      });
    }
    return { cfg, cols, values, entries };
  }

  async function getLastPassStatus() {
    const rawCfg = readRawConfig() || {};
    const lpCfg = normalizeLastPassConfig(rawCfg.lastpass);
    const lpClient = getLastPassClient(rawCfg);
    const cliStatus = await lpClient.getStatus();
    return {
      ...lpCfg,
      installed: Boolean(cliStatus.installed),
      binaryPath: cliStatus.binaryPath || null,
      version: cliStatus.version || null,
      loggedIn: Boolean(cliStatus.loggedIn),
      error: cliStatus.error || null,
    };
  }

  /**
   * Return LLM-safe vault metadata with zero plaintext credentials or keys.
   */
  async function getMetadataStatus() {
    const rawCfg = readRawConfig();
    const cfg = getConfig();
    const key = readLocalKey();
    const lpCfg = normalizeLastPassConfig(rawCfg && rawCfg.lastpass);
    const lpClient = getLastPassClient(rawCfg);
    const lpCliStatus = await lpClient.getStatus();
    const providers = resolveProviders(rawCfg);

    const base = {
      configured: Boolean((cfg && cfg.sheetId) || lpCfg.enabled),
      providers,
      sheetId: cfg && cfg.sheetId ? cfg.sheetId : null,
      sheetUrl: cfg && cfg.sheetUrl ? cfg.sheetUrl : null,
      configPath,
      keyPath,
      keyPresent: Boolean(key),
      keyFingerprint: key ? keyFingerprint(key) : null,
      serviceAccountPresent: sheets.hasServiceAccount(),
      lastpass: {
        enabled: lpCfg.enabled,
        folder: lpCfg.folder,
        sync: lpCfg.sync,
        installed: Boolean(lpCliStatus.installed),
        binaryPath: lpCliStatus.binaryPath || null,
        version: lpCliStatus.version || null,
        loggedIn: Boolean(lpCliStatus.loggedIn),
        error: lpCliStatus.error || null,
      },
      entries: [],
      error: null,
    };

    const waymarkEntries = [];
    if (cfg && cfg.sheetId && sheets.hasServiceAccount()) {
      try {
        const { entries } = await fetchParsedRows();
        for (const e of entries) {
          const userEnc = isEncrypted(e.usernameRaw);
          const passEnc = isEncrypted(e.passwordRaw);
          let canDecrypt = true;
          if (passEnc) {
            canDecrypt = Boolean(key && decryptCell(key, cfg.sheetId, e.passwordRaw) !== null);
          }
          if (userEnc && canDecrypt) {
            canDecrypt = Boolean(key && decryptCell(key, cfg.sheetId, e.usernameRaw) !== null);
          }
          waymarkEntries.push({
            rowNumber: e.rowNumber,
            site: e.site,
            serviceId: e.serviceId,
            category: e.category,
            url: e.url,
            hasUsername: Boolean(e.usernameRaw),
            hasPassword: Boolean(e.passwordRaw),
            usernameEncrypted: userEnc,
            passwordEncrypted: passEnc,
            canDecrypt,
            source: "waymark",
          });
        }
      } catch (err) {
        base.error = err.message;
      }
    }

    const lastpassEntries = [];
    if (lpCfg.enabled && lpCliStatus.installed && lpCliStatus.loggedIn) {
      try {
        const lpList = await lpClient.listEntries({ folder: lpCfg.folder, sync: lpCfg.sync });
        lastpassEntries.push(...lpList);
      } catch (err) {
        base.lastpass.error = err.message;
      }
    }

    const order = providers.length > 0 ? providers : ["waymark", "lastpass"];
    for (const provider of order) {
      if (provider === "waymark") base.entries.push(...waymarkEntries);
      if (provider === "lastpass") base.entries.push(...lastpassEntries);
    }
    return base;
  }

  function decryptField(key, sheetId, raw) {
    if (!raw) return "";
    if (!isEncrypted(raw)) return raw;
    if (!key) {
      throw Object.assign(new Error("Local vault.key is missing — cannot decrypt encrypted credential"), { statusCode: 500 });
    }
    const plain = decryptCell(key, sheetId, raw);
    if (plain === null) {
      throw Object.assign(new Error("Vault decryption failed (vault.key does not match sheet encryption password)"), {
        statusCode: 403,
      });
    }
    return plain;
  }

  async function resolveWaymarkSecret(query) {
    const q = String(query || "").trim().toLowerCase();
    const { cfg, entries } = await fetchParsedRows();
    const key = readLocalKey();
    const match =
      entries.find((e) => e.serviceId && e.serviceId === q) ||
      entries.find((e) => e.site.toLowerCase() === q) ||
      entries.find((e) => e.site.toLowerCase().includes(q) || e.url.toLowerCase().includes(q));

    if (!match) {
      throw Object.assign(new Error(`No vault entry matching '${query}' found in Waymark vault`), { statusCode: 404 });
    }

    const username = decryptField(key, cfg.sheetId, match.usernameRaw);
    const password = decryptField(key, cfg.sheetId, match.passwordRaw);
    return {
      site: match.site,
      serviceId: match.serviceId,
      username,
      password,
      url: match.url,
      category: match.category,
      notes: match.notes,
      source: "waymark",
    };
  }

  /**
   * Runtime-only credential resolution (never call from LLM-facing responses).
   */
  async function resolveSecret(query, resolveOpts = {}) {
    const rawQuery = String(query || "").trim();
    const q = rawQuery.toLowerCase();
    if (!q) throw Object.assign(new Error("Missing site or serviceId"), { statusCode: 400 });

    const source = String(resolveOpts.source || "auto").trim().toLowerCase();
    const rawCfg = readRawConfig();
    const lpCfg = normalizeLastPassConfig(rawCfg && rawCfg.lastpass);
    const lpClient = getLastPassClient(rawCfg);

    let providersToTry;
    if (source === "waymark") {
      providersToTry = ["waymark"];
    } else if (source === "lastpass") {
      providersToTry = ["lastpass"];
    } else {
      providersToTry = resolveProviders(rawCfg);
      if (providersToTry.length === 0) {
        providersToTry = ["waymark"];
      }
    }

    const errors = [];
    for (const provider of providersToTry) {
      try {
        if (provider === "waymark") {
          return await resolveWaymarkSecret(rawQuery);
        }
        if (provider === "lastpass") {
          return await lpClient.resolveSecret(rawQuery, { folder: lpCfg.folder, sync: lpCfg.sync });
        }
      } catch (err) {
        errors.push({ provider, err });
      }
    }

    if (errors.length === 1) {
      throw errors[0].err;
    }
    const non404 = errors.find((e) => e.err && e.err.statusCode && e.err.statusCode !== 404);
    const msg = errors.map((e) => `${e.provider}: ${e.err.message}`).join("; ");
    throw Object.assign(new Error(msg || `No vault entry matching '${rawQuery}' found`), {
      statusCode: non404 ? non404.err.statusCode : 404,
    });
  }

  /**
   * Encrypt any unencrypted non-empty Password cells in the linked Waymark sheet in-place.
   */
  async function encryptPlaintextPasswords() {
    const key = readLocalKey();
    if (!key) {
      throw Object.assign(new Error("Local vault.key not found — run clusterctl secrets init or set-key first"), {
        statusCode: 400,
      });
    }
    const { cfg, cols, values } = await fetchParsedRows();
    if (values.length <= 1) {
      return { encryptedCount: 0, totalRows: 0 };
    }
    const passCol = cols.password;
    const passLetter = colLetter(passCol);
    let encryptedCount = 0;

    for (let r = 1; r < values.length; r += 1) {
      const row = Array.isArray(values[r]) ? values[r] : [];
      const raw = String(row[passCol] || "").trim();
      if (!raw || isEncrypted(raw)) continue;
      const enc = encryptCell(key, cfg.sheetId, raw);
      const cellRange = `${passLetter}${r + 1}`;
      await sheets.updateRange(cfg.sheetId, cellRange, [[enc]]);
      encryptedCount += 1;
    }

    return {
      encryptedCount,
      totalRows: values.length - 1,
    };
  }

  /**
   * Ensure an empty-password row exists in the Waymark vault sheet.
   */
  async function ensureEntry({ site, serviceId = "", username = "", url = "", category = "Cluster", notes = "" } = {}) {
    const cleanSite = String(site || "").trim();
    if (!cleanSite) {
      throw Object.assign(new Error("site is required"), { statusCode: 400 });
    }
    const cleanServiceId = String(serviceId || "").trim();
    const cleanUsername = String(username || "").trim();
    const cleanUrl = String(url || "").trim();
    const cleanCategory = String(category || "Cluster").trim();
    const cleanNotes = String(notes || "").trim();

    const { cfg, cols, values, entries } = await fetchParsedRows();
    const existing =
      (cleanServiceId && entries.find((e) => e.serviceId && e.serviceId.toLowerCase() === cleanServiceId.toLowerCase())) ||
      entries.find((e) => e.site.toLowerCase() === cleanSite.toLowerCase());

    if (existing) {
      return {
        created: false,
        rowNumber: existing.rowNumber,
        site: existing.site,
        serviceId: existing.serviceId,
        hasUsername: Boolean(existing.usernameRaw),
        hasPassword: Boolean(existing.passwordRaw),
        sheetId: cfg.sheetId,
        sheetUrl: cfg.sheetUrl,
      };
    }

    const nextRow = Math.max(2, values.length + 1);
    let finalNotes = cleanNotes;
    if (cleanServiceId && !/service\s*=\s*[a-z0-9_-]+/i.test(cleanNotes)) {
      finalNotes = cleanNotes ? `service=${cleanServiceId}; ${cleanNotes}` : `service=${cleanServiceId}`;
    }

    const maxCol = Math.max(cols.site, cols.username, cols.password, cols.url, cols.category, cols.notes, 5);
    const row = new Array(maxCol + 1).fill("");
    row[cols.site] = cleanSite;
    row[cols.username] = cleanUsername;
    row[cols.password] = "";
    row[cols.url] = cleanUrl;
    row[cols.category] = cleanCategory;
    row[cols.notes] = finalNotes;

    const endCol = colLetter(maxCol);
    await sheets.updateRange(cfg.sheetId, `A${nextRow}:${endCol}${nextRow}`, [row]);

    return {
      created: true,
      rowNumber: nextRow,
      site: cleanSite,
      serviceId: cleanServiceId || inferServiceId({ site: cleanSite, url: cleanUrl, notes: finalNotes }),
      hasUsername: Boolean(cleanUsername),
      hasPassword: false,
      sheetId: cfg.sheetId,
      sheetUrl: cfg.sheetUrl,
    };
  }

  /**
   * Encrypt a password in memory with local vault.key and store it in the Waymark sheet.
   * Optionally mirrors the credential blindly to LastPass via stdin pipes.
   */
  async function setSecretEntry({
    site,
    serviceId = "",
    username = "",
    password = "",
    url = "",
    category = "Cluster",
    notes = "",
    mirrorLastPass = false,
    requireLastPass = false,
    lpFolder = "",
    lpName = "",
  } = {}) {
    const cleanServiceId = String(serviceId || "").trim();
    const cleanSite = String(site || cleanServiceId || "").trim();
    if (!cleanSite) {
      throw Object.assign(new Error("site or serviceId is required"), { statusCode: 400 });
    }
    const cleanPassword = String(password || "");
    if (!cleanPassword.trim()) {
      throw Object.assign(new Error("password is required"), { statusCode: 400 });
    }

    const key = readLocalKey();
    if (!key) {
      throw Object.assign(new Error("Local vault.key not found — run clusterctl secrets init or set-key first"), {
        statusCode: 400,
      });
    }

    const cleanUsername = String(username || "").trim();
    const cleanUrl = String(url || "").trim();
    const cleanCategory = String(category || "Cluster").trim();
    const cleanNotes = String(notes || "").trim();

    const { cfg, cols, values, entries } = await fetchParsedRows();
    const encryptedPassword = encryptCell(key, cfg.sheetId, cleanPassword);

    const existing =
      (cleanServiceId && entries.find((e) => e.serviceId && e.serviceId.toLowerCase() === cleanServiceId.toLowerCase())) ||
      entries.find((e) => e.site.toLowerCase() === cleanSite.toLowerCase());

    let finalNotes = cleanNotes;
    if (cleanServiceId && !/service\s*=\s*[a-z0-9_-]+/i.test(cleanNotes)) {
      finalNotes = cleanNotes ? `service=${cleanServiceId}; ${cleanNotes}` : `service=${cleanServiceId}`;
    }

    let waymarkResult;
    if (existing) {
      const passCell = `${colLetter(cols.password)}${existing.rowNumber}`;
      await sheets.updateRange(cfg.sheetId, passCell, [[encryptedPassword]]);
      if (cleanUsername && cleanUsername !== existing.usernameRaw) {
        const userCell = `${colLetter(cols.username)}${existing.rowNumber}`;
        await sheets.updateRange(cfg.sheetId, userCell, [[cleanUsername]]);
      }
      waymarkResult = {
        created: false,
        rowNumber: existing.rowNumber,
        site: existing.site,
        serviceId: existing.serviceId || cleanServiceId || null,
        hasUsername: Boolean(cleanUsername || existing.usernameRaw),
        hasPassword: true,
        encrypted: true,
        sheetId: cfg.sheetId,
        sheetUrl: cfg.sheetUrl,
      };
    } else {
      const nextRow = Math.max(2, values.length + 1);
      const maxCol = Math.max(cols.site, cols.username, cols.password, cols.url, cols.category, cols.notes, 5);
      const row = new Array(maxCol + 1).fill("");
      row[cols.site] = cleanSite;
      row[cols.username] = cleanUsername;
      row[cols.password] = encryptedPassword;
      row[cols.url] = cleanUrl;
      row[cols.category] = cleanCategory;
      row[cols.notes] = finalNotes;

      const endCol = colLetter(maxCol);
      await sheets.updateRange(cfg.sheetId, `A${nextRow}:${endCol}${nextRow}`, [row]);

      waymarkResult = {
        created: true,
        rowNumber: nextRow,
        site: cleanSite,
        serviceId: cleanServiceId || inferServiceId({ site: cleanSite, url: cleanUrl, notes: finalNotes }),
        hasUsername: Boolean(cleanUsername),
        hasPassword: true,
        encrypted: true,
        sheetId: cfg.sheetId,
        sheetUrl: cfg.sheetUrl,
      };
    }

    if (mirrorLastPass) {
      const lpClient = getLastPassClient();
      try {
        const lpRes = await lpClient.upsertEntry({
          name: lpName || cleanSite,
          folder: lpFolder || cleanCategory || "Social",
          username: cleanUsername,
          password: cleanPassword,
          url: cleanUrl,
          notes: finalNotes,
        });
        waymarkResult.lastpass = lpRes;
      } catch (err) {
        if (requireLastPass) {
          throw err;
        }
        waymarkResult.lastpass = {
          ok: false,
          skipped: true,
          error: err.message,
        };
      }
    }

    return waymarkResult;
  }

  /**
   * Search LastPass vault entries strictly by non-secret metadata.
   */
  async function searchLastPassEntries({ query = "", folder, sync } = {}) {
    const rawCfg = readRawConfig() || {};
    const lpCfg = normalizeLastPassConfig(rawCfg.lastpass);
    const lpClient = getLastPassClient(rawCfg);
    const effectiveFolder = folder !== undefined ? folder : lpCfg.folder;
    const effectiveSync = sync !== undefined ? sync : lpCfg.sync;
    return lpClient.searchEntries({ query, folder: effectiveFolder, sync: effectiveSync });
  }

  /**
   * Blindly pull selected LastPass entries by ID or unambiguous name and encrypt into Waymark Vault.
   * Never returns, prints, or logs plaintext usernames, passwords, or raw LastPass notes.
   */
  async function importFromLastPass(specs = [], { folder = "", sync, category = "", dryRun = false, overwrite = true } = {}) {
    const rawCfg = readRawConfig() || {};
    const lpCfg = normalizeLastPassConfig(rawCfg.lastpass);
    const lpClient = getLastPassClient(rawCfg);
    const effectiveSync = sync !== undefined ? sync : lpCfg.sync;

    const normalizedSpecs = (Array.isArray(specs) ? specs : [specs])
      .map((s) => (typeof s === "string" ? { query: s } : s && typeof s === "object" ? s : null))
      .filter((s) => s && String(s.query || "").trim());

    const imported = [];
    const skipped = [];
    const errors = [];

    let existingWaymarkEntries = [];
    if (!overwrite && !dryRun) {
      try {
        const fetched = await fetchParsedRows();
        existingWaymarkEntries = fetched.entries || [];
      } catch {
        existingWaymarkEntries = [];
      }
    }

    for (const spec of normalizedSpecs) {
      const query = String(spec.query || "").trim();
      const targetFolder = spec.folder !== undefined ? spec.folder : folder;
      try {
        const meta = await lpClient.resolveEntryMetadata(query, {
          folder: targetFolder,
          sync: effectiveSync,
          exact: Boolean(spec.exact),
        });
        const targetSite = String(spec.site || meta.site || "").trim();
        const targetServiceId = String(spec.serviceId || meta.serviceId || "").trim();
        const targetCategory = String(spec.category || category || meta.category || "Social").trim();

        if (dryRun) {
          imported.push({
            ok: true,
            dryRun: true,
            query,
            matchedId: meta.id,
            site: targetSite,
            serviceId: targetServiceId || null,
            category: targetCategory,
            url: meta.url || "",
          });
          continue;
        }

        if (!overwrite) {
          const exists = existingWaymarkEntries.find(
            (e) =>
              (targetServiceId && e.serviceId && e.serviceId.toLowerCase() === targetServiceId.toLowerCase()) ||
              e.site.toLowerCase() === targetSite.toLowerCase()
          );
          if (exists) {
            skipped.push({
              query,
              matchedId: meta.id,
              rowNumber: exists.rowNumber,
              site: exists.site,
              reason: "already_exists",
            });
            continue;
          }
        }

        const resolved = await lpClient.resolveSecret(meta.id, {
          folder: targetFolder,
          sync: effectiveSync,
          exact: true,
        });

        if (!String(resolved.password || "").trim()) {
          skipped.push({
            query,
            matchedId: meta.id,
            site: targetSite,
            reason: "empty_password",
          });
          continue;
        }

        const noteParts = [];
        if (targetServiceId) noteParts.push(`service=${targetServiceId}`);
        if (spec.notes) noteParts.push(String(spec.notes).trim());
        noteParts.push(`lpId=${meta.id}`);
        noteParts.push("synced-from=lastpass");
        const safeNotes = noteParts.join("; ");

        const saved = await setSecretEntry({
          site: targetSite,
          serviceId: targetServiceId,
          username: resolved.username,
          password: resolved.password,
          url: resolved.url || meta.url || "",
          category: targetCategory,
          notes: safeNotes,
          mirrorLastPass: false,
        });

        imported.push({
          ok: true,
          created: saved.created,
          query,
          matchedId: meta.id,
          rowNumber: saved.rowNumber,
          site: saved.site,
          serviceId: saved.serviceId,
          category: targetCategory,
          url: resolved.url || meta.url || "",
          hasUsername: saved.hasUsername,
          hasPassword: saved.hasPassword,
          encrypted: saved.encrypted,
        });
      } catch (err) {
        errors.push({
          query,
          error: err.message,
          ...(err.statusCode ? { statusCode: err.statusCode } : {}),
          ...(err.candidates ? { candidates: err.candidates } : {}),
        });
      }
    }

    return {
      ok: errors.length === 0,
      dryRun,
      imported,
      skipped,
      errors,
    };
  }

  /**
   * Blindly resolve named Waymark Vault entries in memory and upsert them into LastPass via stdin pipes.
   * Never returns, prints, or logs plaintext usernames, passwords, or notes.
   */
  async function exportToLastPass(queries = [], { lpFolder = "Social", sync, dryRun = false } = {}) {
    const rawCfg = readRawConfig() || {};
    const lpCfg = normalizeLastPassConfig(rawCfg.lastpass);
    const lpClient = getLastPassClient(rawCfg);
    const effectiveSync = sync !== undefined ? sync : lpCfg.sync;
    const list = (Array.isArray(queries) ? queries : [queries])
      .map((q) => String(q || "").trim())
      .filter(Boolean);

    const exported = [];
    const errors = [];

    for (const query of list) {
      try {
        if (dryRun) {
          const { entries } = await fetchParsedRows();
          const q = query.toLowerCase();
          const match =
            entries.find((e) => e.serviceId && e.serviceId === q) ||
            entries.find((e) => e.site.toLowerCase() === q) ||
            entries.find((e) => e.site.toLowerCase().includes(q) || e.url.toLowerCase().includes(q));
          if (!match) {
            throw Object.assign(new Error(`No vault entry matching '${query}' found in Waymark vault`), { statusCode: 404 });
          }
          exported.push({
            ok: true,
            dryRun: true,
            query,
            site: match.site,
            serviceId: match.serviceId,
            category: lpFolder || match.category || "Social",
            url: match.url || "",
          });
          continue;
        }

        const resolved = await resolveWaymarkSecret(query);
        if (!String(resolved.password || "").trim()) {
          throw Object.assign(new Error(`Waymark vault entry '${query}' has an empty password`), { statusCode: 400 });
        }
        const targetFolder = lpFolder || resolved.category || "Social";
        const lpRes = await lpClient.upsertEntry({
          name: resolved.site,
          folder: targetFolder,
          username: resolved.username,
          password: resolved.password,
          url: resolved.url,
          notes: resolved.notes,
          sync: effectiveSync,
        });
        exported.push({
          ...lpRes,
          query,
          serviceId: resolved.serviceId || null,
        });
      } catch (err) {
        errors.push({
          query,
          error: err.message,
          ...(err.statusCode ? { statusCode: err.statusCode } : {}),
        });
      }
    }

    return {
      ok: errors.length === 0,
      dryRun,
      exported,
      errors,
    };
  }

  return {
    configPath,
    keyPath,
    getConfig,
    saveConfig,
    saveLastPassConfig,
    getLastPassStatus,
    searchLastPassEntries,
    importFromLastPass,
    exportToLastPass,
    readLocalKey,
    writeLocalKey,
    ensureLocalKey,
    getMetadataStatus,
    resolveSecret,
    encryptPlaintextPasswords,
    ensureEntry,
    setSecretEntry,
  };
}

module.exports = {
  findColumns,
  inferServiceId,
  normalizeLastPassConfig,
  resolveProviders,
  createVaultClient,
};
