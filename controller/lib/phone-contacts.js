"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadInventory, nodeRequest } = require("./cluster");
const {
  httpsJson,
  discoverAccounts,
} = require("../../shared/drive-indexer");

const DEFAULT_CACHE_PATH = path.join(
  os.homedir(),
  ".cluster",
  "data",
  "drive-indexer",
  "household-contacts-cache.json"
);
const DEFAULT_SITE_CONFIG = path.join(os.homedir(), ".cluster", "site-config.json");

function normalizePhoneDigits(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(1);
  return digits;
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function parseJsonStdout(res) {
  const stdout = res && res.data && res.data.stdout ? String(res.data.stdout).trim() : "";
  if (!stdout) return [];
  try {
    const parsed = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeContactName(raw) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

function hasContactsScope(scopeStr) {
  const tokens = String(scopeStr || "").trim().split(/\s+/).filter(Boolean);
  return (
    tokens.includes("https://www.googleapis.com/auth/contacts.readonly") ||
    tokens.includes("https://www.googleapis.com/auth/contacts")
  );
}

function formatBirthday(bdayObj) {
  const d = bdayObj && bdayObj.date;
  if (!d || !d.month || !d.day) return "";
  const mm = String(d.month).padStart(2, "0");
  const dd = String(d.day).padStart(2, "0");
  return d.year ? `${d.year}-${mm}-${dd}` : `${mm}-${dd}`;
}

function buildContactMaps(existingContacts = []) {
  const byName = new Map();
  const byPhone = new Map();
  const byEmail = new Map();
  for (const c of existingContacts) {
    const name = normalizeContactName(c.Name || c.name);
    if (!name) continue;
    byName.set(name.toLowerCase(), c);
    const d = normalizePhoneDigits(c.Phone || c.phone);
    if (d.length >= 7) byPhone.set(d, c);
    const e = String(c.Email || c.email || "").trim().toLowerCase();
    if (e) byEmail.set(e, c);
  }
  return { byName, byPhone, byEmail };
}

function mergeContactEntry(maps, entry) {
  const name = normalizeContactName(entry.name);
  const phone = String(entry.number || entry.phone || "").trim();
  const email = String(entry.email || "").trim().toLowerCase();
  const digits = normalizePhoneDigits(phone);
  if (!name || /^\+?[\d\s()-]+$/.test(name)) return { added: false, enriched: false };

  const nameKey = name.toLowerCase();
  const existing =
    maps.byName.get(nameKey) ||
    (digits.length >= 7 ? maps.byPhone.get(digits) : null) ||
    (email ? maps.byEmail.get(email) : null);

  if (existing) {
    let enriched = false;
    if (!existing.Phone && phone) { existing.Phone = phone; enriched = true; }
    if (!existing.Email && email) { existing.Email = email; enriched = true; }
    if (!existing.Birthday && entry.birthday) { existing.Birthday = entry.birthday; enriched = true; }
    if ((!existing.Role || existing.Role === "Contact") && entry.role && entry.role !== "Contact") {
      existing.Role = entry.role;
      enriched = true;
    }
    if (!existing.SourceNode && entry.sourceNode) existing.SourceNode = entry.sourceNode;
    if (digits.length >= 7 && !maps.byPhone.has(digits)) maps.byPhone.set(digits, existing);
    if (email && !maps.byEmail.has(email)) maps.byEmail.set(email, existing);
    return { added: false, enriched };
  }

  const row = {
    Name: name,
    Phone: phone,
    Email: email,
    Role: entry.role || "Contact",
    Group: entry.group || "Phone Contacts",
    Share_Data_Sheet: "",
    Social_Data_Location: "",
    Birthday: entry.birthday || "",
    Provenance: entry.provenance || (entry.sourceNode ? `android:${entry.sourceNode}` : "contact"),
    SourceNode: entry.sourceNode || "",
    Notes: entry.note || "",
  };
  maps.byName.set(nameKey, row);
  if (digits.length >= 7) maps.byPhone.set(digits, row);
  if (email) maps.byEmail.set(email, row);
  return { added: true, enriched: false };
}

async function writeMergedContactsToWaymarkSheet(sheetId, allContacts) {
  const accounts = await discoverAccounts({ includeWaymarkFallback: true });
  const primaryEmail = (process.env.GOOGLE_PRIMARY_EMAIL || "").trim().toLowerCase();
  const primary =
    (primaryEmail && accounts.find((a) => String(a.email || "").toLowerCase() === primaryEmail)) || accounts[0];
  if (!primary || !primary.accessToken) {
    return { pushed: false, addedToSheet: 0, updatedSheetRows: 0, reason: "no Google token available" };
  }

  const headers = [
    "Name", "Phone", "Email", "Role", "Group",
    "Share_Data_Sheet", "Social_Data_Location", "Birthday", "Provenance", "Notes",
  ];
  const existing = await httpsJson(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Sheet1!A1:J5000`,
    { headers: { Authorization: `Bearer ${primary.accessToken}` }, timeoutMs: 12000 }
  );
  const rows = Array.isArray(existing.values) ? existing.values : [];
  const sheetHeaders = rows[0] && rows[0].length ? rows[0] : headers;

  // Preserve any rows edited directly inside Waymark Sheet first, then enrich/merge from cache
  const mergedFromSheet = rows.slice(1).filter((r) => r && r.some(Boolean)).map((r) => {
    const obj = {};
    sheetHeaders.forEach((h, i) => { obj[String(h).trim()] = r[i] || ""; });
    return obj;
  });
  const sheetMaps = buildContactMaps(mergedFromSheet);
  let addedToSheet = 0;
  let updatedSheetRows = 0;
  for (const c of allContacts) {
    const res = mergeContactEntry(sheetMaps, {
      name: c.Name,
      phone: c.Phone,
      email: c.Email,
      role: c.Role,
      group: c.Group,
      birthday: c.Birthday,
      provenance: c.Provenance,
      sourceNode: c.SourceNode,
      note: c.Notes,
    });
    if (res.added) addedToSheet += 1;
    if (res.enriched) updatedSheetRows += 1;
  }

  const finalRows = Array.from(sheetMaps.byName.values());
  const values = [headers, ...finalRows.map((c) => headers.map((h) => c[h] || ""))];
  await httpsJson(
    `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Sheet1!A1:J${values.length}?valueInputOption=USER_ENTERED`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${primary.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ values }),
      timeoutMs: 20000,
    }
  );

  return { pushed: true, addedToSheet, updatedSheetRows, sheetTotal: finalRows.length };
}

async function persistContactsAndPush({ allContacts, siteConfig, cachedObj, cachePath, pushToWaymark }) {
  const sheetId =
    (siteConfig && siteConfig.waymark && siteConfig.waymark.householdContactsSheetId) ||
    (cachedObj && cachedObj.sheetId) ||
    null;

  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(
    cachePath,
    JSON.stringify(
      {
        sheetId,
        updatedAt: new Date().toISOString(),
        contacts: allContacts,
      },
      null,
      2
    ) + "\n",
    { mode: 0o600 }
  );
  try {
    fs.chmodSync(cachePath, 0o600);
  } catch {}

  let sheetResult = { pushed: false, addedToSheet: 0, updatedSheetRows: 0 };
  if (pushToWaymark && sheetId) {
    sheetResult = await writeMergedContactsToWaymarkSheet(sheetId, allContacts);
  }
  return { sheetId, sheetResult };
}

/**
 * Pull contacts and call-log identities from online Android nodes into Household Contacts cache + Waymark sheet.
 * @param {object} [opts]
 */
async function syncAndroidPhoneContacts({
  siteConfigPath = DEFAULT_SITE_CONFIG,
  cachePath = DEFAULT_CACHE_PATH,
  pushToWaymark = true,
} = {}) {
  const siteConfig = readJsonSafe(siteConfigPath, {});
  const inv = loadInventory();
  const androidNodes = (inv.nodes || []).filter(
    (n) => n && (n.platform === "android" || String(n.id || "").startsWith("android-"))
  );

  const cachedObj = readJsonSafe(cachePath, { contacts: [] });
  const existingContacts = Array.isArray(cachedObj)
    ? cachedObj
    : (cachedObj && Array.isArray(cachedObj.contacts) ? cachedObj.contacts : []);

  const maps = buildContactMaps(existingContacts);

  const byNode = [];
  let phonesScanned = 0;
  let phoneContactsFound = 0;
  let netNewAdded = 0;

  for (const node of androidNodes) {
    let contactList = [];
    let callList = [];
    try {
      const cRes = await nodeRequest(
        node,
        "POST",
        "/api/exec",
        { command: "termux-contact-list", timeoutMs: 8000 },
        { timeoutMs: 10000 }
      );
      contactList = parseJsonStdout(cRes);
      phonesScanned += 1;
    } catch (err) {
      byNode.push({ nodeId: node.id, ok: false, error: err.message });
      continue;
    }

    try {
      const lRes = await nodeRequest(
        node,
        "POST",
        "/api/exec",
        { command: "termux-call-log -l 50", timeoutMs: 8000 },
        { timeoutMs: 10000 }
      );
      callList = parseJsonStdout(lRes);
    } catch {}

    let nodeAdded = 0;
    phoneContactsFound += contactList.length;
    for (const c of contactList) {
      if (mergeContactEntry(maps, { name: c.name, number: c.number, sourceNode: node.id }).added) {
        nodeAdded += 1;
        netNewAdded += 1;
      }
    }
    for (const cl of callList) {
      if (
        cl &&
        cl.name &&
        cl.name !== "Unknown" &&
        mergeContactEntry(maps, {
          name: cl.name,
          number: cl.phone_number,
          sourceNode: node.id,
          note: "From call log",
        }).added
      ) {
        nodeAdded += 1;
        netNewAdded += 1;
      }
    }
    byNode.push({
      nodeId: node.id,
      ok: true,
      contacts: contactList.length,
      callLogEntries: callList.length,
      added: nodeAdded,
    });
  }

  const allContacts = Array.from(maps.byName.values());
  const { sheetId, sheetResult } = await persistContactsAndPush({
    allContacts,
    siteConfig,
    cachedObj,
    cachePath,
    pushToWaymark,
  });

  return {
    ok: true,
    phonesScanned,
    phoneContactsFound,
    netNewAdded,
    totalContacts: allContacts.length,
    sheetId,
    addedToSheet: sheetResult.addedToSheet || 0,
    updatedSheetRows: sheetResult.updatedSheetRows || 0,
    byNode,
  };
}

/**
 * Pull saved contacts from Google People API into Household Contacts cache + Waymark sheet.
 * @param {object} [opts]
 */
async function syncGoogleContacts({
  account = null,
  siteConfigPath = DEFAULT_SITE_CONFIG,
  cachePath = DEFAULT_CACHE_PATH,
  pushToWaymark = true,
} = {}) {
  const siteConfig = readJsonSafe(siteConfigPath, {});
  const cachedObj = readJsonSafe(cachePath, { contacts: [] });
  const existingContacts = Array.isArray(cachedObj)
    ? cachedObj
    : (cachedObj && Array.isArray(cachedObj.contacts) ? cachedObj.contacts : []);
  const maps = buildContactMaps(existingContacts);

  const accounts = (
    await discoverAccounts({ includeWaymarkFallback: false, targetAccount: account })
  ).filter((a) => hasContactsScope(a.scope));

  if (!accounts.length) {
    throw new Error(
      "No authorized token with Google Contacts scope found. Run './scripts/clusterctl drive auth --with-contacts'."
    );
  }

  let googleContactsFound = 0;
  let netNewAdded = 0;
  let enrichedExisting = 0;
  const byAccount = [];

  for (const acc of accounts) {
    let pageToken = null;
    let pages = 0;
    let acctFound = 0;
    let acctAdded = 0;
    let acctEnriched = 0;

    while (pages < 20) {
      pages += 1;
      const params = new URLSearchParams({
        personFields: "names,phoneNumbers,emailAddresses,birthdays,organizations",
        pageSize: "1000",
      });
      if (pageToken) params.set("pageToken", pageToken);

      const res = await httpsJson(
        `https://people.googleapis.com/v1/people/me/connections?${params.toString()}`,
        { headers: { Authorization: `Bearer ${acc.accessToken}` }, timeoutMs: 15000 }
      );
      const connections = Array.isArray(res.connections) ? res.connections : [];
      for (const person of connections) {
        const displayName =
          person && Array.isArray(person.names) && person.names[0] && person.names[0].displayName;
        if (!displayName) continue;
        acctFound += 1;
        googleContactsFound += 1;
        const phone =
          (Array.isArray(person.phoneNumbers) && person.phoneNumbers[0] && person.phoneNumbers[0].value) || "";
        const email =
          (Array.isArray(person.emailAddresses) && person.emailAddresses[0] && person.emailAddresses[0].value) || "";
        const org = Array.isArray(person.organizations) && person.organizations[0];
        const role = (org && (org.title || org.name)) || "Contact";
        const birthday = Array.isArray(person.birthdays) ? formatBirthday(person.birthdays[0]) : "";

        const mRes = mergeContactEntry(maps, {
          name: displayName,
          phone,
          email,
          role,
          birthday,
          group: "Google Contacts",
          provenance: `google-contacts:${acc.email}`,
        });
        if (mRes.added) {
          acctAdded += 1;
          netNewAdded += 1;
        }
        if (mRes.enriched) {
          acctEnriched += 1;
          enrichedExisting += 1;
        }
      }
      pageToken = res.nextPageToken || null;
      if (!pageToken) break;
    }

    byAccount.push({
      account: acc.email,
      found: acctFound,
      added: acctAdded,
      enriched: acctEnriched,
    });
  }

  const allContacts = Array.from(maps.byName.values());
  const { sheetId, sheetResult } = await persistContactsAndPush({
    allContacts,
    siteConfig,
    cachedObj,
    cachePath,
    pushToWaymark,
  });

  return {
    ok: true,
    accountsSynced: accounts.length,
    googleContactsFound,
    netNewAdded,
    enrichedExisting,
    totalContacts: allContacts.length,
    sheetId,
    addedToSheet: sheetResult.addedToSheet || 0,
    updatedSheetRows: sheetResult.updatedSheetRows || 0,
    byAccount,
  };
}

module.exports = {
  normalizePhoneDigits,
  syncAndroidPhoneContacts,
  syncGoogleContacts,
};
