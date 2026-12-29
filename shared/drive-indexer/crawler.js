"use strict";

const { httpsJson } = require("./auth");

const KNOWN_TESTS_FOLDER_ID = "1Qh_keU8NHqevMJBAX7sAZkp2pr07s9-q";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const DRIVE_FIELDS =
  "nextPageToken,files(id,name,mimeType,parents,size,md5Checksum,version," +
  "createdTime,modifiedTime,ownedByMe,shared,webViewLink,trashed)";
const CHANGE_FIELDS =
  "nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType," +
  "parents,size,md5Checksum,version,createdTime,modifiedTime,ownedByMe,shared,webViewLink,trashed))";

/**
 * Identify CI test artifact folder trees and Waymark example folder trees recursively.
 * @param {Array<object>} files
 */
function identifySpecialFolders(files = []) {
  const ciFolderIds = new Set([KNOWN_TESTS_FOLDER_ID]);
  const exampleFolderIds = new Set();

  for (const f of files) {
    if (!f || f.mimeType !== FOLDER_MIME) continue;
    const name = String(f.name || "");
    if (/^(feature|fix|chore|main|refactor)\/.*—\s*202\d/i.test(name) || name === "Tests") {
      ciFolderIds.add(f.id);
    }
    if (/^(Examples|WayMark Examples)$/i.test(name)) {
      exampleFolderIds.add(f.id);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const f of files) {
      if (!f || f.mimeType !== FOLDER_MIME) continue;
      const parents = Array.isArray(f.parents) ? f.parents : [];
      if (!ciFolderIds.has(f.id) && parents.some((p) => ciFolderIds.has(p))) {
        ciFolderIds.add(f.id);
        changed = true;
      }
      if (!exampleFolderIds.has(f.id) && parents.some((p) => exampleFolderIds.has(p))) {
        exampleFolderIds.add(f.id);
        changed = true;
      }
    }
  }

  return { ciFolderIds, exampleFolderIds };
}

/**
 * Resolve slash-delimited folder paths for a flat list of Drive file records.
 * @param {Array<object>} files
 * @returns {Map<string, string>}
 */
function resolveFolderPaths(files = []) {
  const byId = new Map();
  for (const f of files) {
    if (f && f.id) byId.set(f.id, f);
  }

  const out = new Map();
  for (const f of files) {
    if (!f || !f.id) continue;
    const parts = [];
    let cur = f;
    const seen = new Set([f.id]);
    while (cur && Array.isArray(cur.parents) && cur.parents.length) {
      const pid = cur.parents[0];
      if (!pid || seen.has(pid)) break;
      seen.add(pid);
      const parent = byId.get(pid);
      if (parent) {
        parts.unshift(parent.name || pid);
        cur = parent;
      } else {
        break;
      }
    }
    out.set(f.id, parts.join("/"));
  }
  return out;
}

/**
 * Determine whether a Drive item is an internal/CI/example noise artifact.
 * @param {object} file
 * @param {string} folderPath
 * @param {Set<string>} ciFolderIds
 * @param {Set<string>} exampleFolderIds
 * @returns {string|null}
 */
function classifyIgnoreReason(file, folderPath, ciFolderIds, exampleFolderIds) {
  const name = String((file && file.name) || "");
  if (name.startsWith(".")) return "waymark_internal";

  const parents = Array.isArray(file && file.parents) ? file.parents : [];
  if (
    ciFolderIds.has(file.id) ||
    parents.some((p) => ciFolderIds.has(p)) ||
    /^e2e-(public|private)-\d+/i.test(name)
  ) {
    return "ci_test_artifact";
  }

  if (
    exampleFolderIds.has(file.id) ||
    parents.some((p) => exampleFolderIds.has(p)) ||
    /(?:^|\/)(?:Examples|WayMark Examples)(?:\/|$)/i.test(String(folderPath || ""))
  ) {
    return "waymark_example";
  }

  return null;
}

function toStoreRecord(file, folderPath, ignoreReason) {
  const version = file.md5Checksum || (file.version !== undefined ? String(file.version) : null);
  return {
    fileId: file.id,
    name: file.name || "Untitled",
    mimeType: file.mimeType || "application/octet-stream",
    folderPath: folderPath || "",
    parents: Array.isArray(file.parents) ? file.parents : [],
    sizeBytes: file.size !== undefined && file.size !== null ? Number(file.size) : null,
    md5OrVersion: version,
    createdTime: file.createdTime || null,
    modifiedTime: file.modifiedTime || null,
    ownedByMe: Boolean(file.ownedByMe),
    shared: Boolean(file.shared),
    webViewLink: file.webViewLink || null,
    ignoreReason,
    trashed: Boolean(file.trashed),
  };
}

/**
 * Run either a full Drive crawl or an incremental Drive Changes sync for one account.
 * @param {object} store
 * @param {object} account
 * @param {object} [opts]
 */
async function crawlAccount(store, account, { full = false, fetchJson = httpsJson, maxPages = 50 } = {}) {
  if (!store || !account || !account.email || !account.accessToken) {
    throw new Error("crawlAccount requires store and account with email + accessToken");
  }

  const prev = store.getAccount(account.email);
  const canIncremental =
    !full &&
    Boolean(prev && prev.start_page_token) &&
    Boolean(prev.full_drive_scope) === Boolean(account.fullDriveScope);

  const authHeaders = { Authorization: `Bearer ${account.accessToken}` };
  let mode = canIncremental ? "incremental" : "full";
  let nextStartPageToken = prev ? prev.start_page_token : null;
  let upserted = 0;
  let trashedCount = 0;

  if (canIncremental) {
    let pageToken = prev.start_page_token;
    let pages = 0;
    const changedFiles = [];

    while (pageToken && pages < maxPages) {
      pages += 1;
      const params = new URLSearchParams({
        pageToken,
        pageSize: "1000",
        fields: CHANGE_FIELDS,
        includeItemsFromAllDrives: "true",
        supportsAllDrives: "true",
      });
      const res = await fetchJson(
        `https://www.googleapis.com/drive/v3/changes?${params.toString()}`,
        { headers: authHeaders, timeoutMs: 15000 }
      );
      for (const ch of Array.isArray(res.changes) ? res.changes : []) {
        if (!ch || !ch.fileId) continue;
        if (ch.removed || (ch.file && ch.file.trashed)) {
          store.markTrashed(account.email, ch.fileId);
          trashedCount += 1;
        } else if (ch.file) {
          changedFiles.push(ch.file);
        }
      }
      if (res.newStartPageToken) nextStartPageToken = res.newStartPageToken;
      pageToken = res.nextPageToken || null;
    }

    if (changedFiles.length) {
      const existingRows = store.listFiles({ account: account.email, includeIgnored: true, limit: 1000 });
      const merged = [
        ...existingRows.map((r) => ({
          id: r.file_id,
          name: r.name,
          mimeType: r.mime_type,
          parents: JSON.parse(r.parents_json || "[]"),
        })),
        ...changedFiles,
      ];
      const { ciFolderIds, exampleFolderIds } = identifySpecialFolders(merged);
      const folderPaths = resolveFolderPaths(merged);
      const records = changedFiles.map((f) => {
        const fp = folderPaths.get(f.id) || "";
        return toStoreRecord(f, fp, classifyIgnoreReason(f, fp, ciFolderIds, exampleFolderIds));
      });
      const batch = store.upsertFilesBatch(account.email, records);
      upserted = batch.count;
    }
  } else {
    mode = "full";
    try {
      const startRes = await fetchJson(
        "https://www.googleapis.com/drive/v3/changes/startPageToken?supportsAllDrives=true",
        { headers: authHeaders, timeoutMs: 10000 }
      );
      if (startRes && startRes.startPageToken) nextStartPageToken = startRes.startPageToken;
    } catch {}

    let pageToken = null;
    let pages = 0;
    const allFiles = [];
    while (pages < maxPages) {
      pages += 1;
      const params = new URLSearchParams({
        q: "trashed = false",
        pageSize: "1000",
        fields: DRIVE_FIELDS,
        includeItemsFromAllDrives: "true",
        supportsAllDrives: "true",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const res = await fetchJson(
        `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
        { headers: authHeaders, timeoutMs: 15000 }
      );
      if (Array.isArray(res.files)) allFiles.push(...res.files);
      pageToken = res.nextPageToken || null;
      if (!pageToken) break;
    }

    const { ciFolderIds, exampleFolderIds } = identifySpecialFolders(allFiles);
    const folderPaths = resolveFolderPaths(allFiles);
    const records = allFiles.map((f) => {
      const fp = folderPaths.get(f.id) || "";
      return toStoreRecord(f, fp, classifyIgnoreReason(f, fp, ciFolderIds, exampleFolderIds));
    });
    const batch = store.upsertFilesBatch(account.email, records);
    upserted = batch.count;
  }

  store.rebuildFts();
  const st = store.stats(account.email);
  store.upsertAccount({
    email: account.email,
    tokenPath: account.tokenPath || null,
    scope: account.scope || null,
    fullDriveScope: Boolean(account.fullDriveScope),
    startPageToken: nextStartPageToken,
    lastScanAt: new Date().toISOString(),
    totalFiles: st.totalFiles,
    realFiles: st.realFiles,
    ignoredFiles: st.ignoredFiles,
  });

  return {
    ok: true,
    account: account.email,
    mode,
    fullDriveScope: Boolean(account.fullDriveScope),
    upserted,
    trashedCount,
    totalFiles: st.totalFiles,
    realFiles: st.realFiles,
    ignoredFiles: st.ignoredFiles,
    startPageToken: nextStartPageToken,
  };
}

/**
 * Build a concise inventory report from the local Drive catalog store.
 * @param {object} store
 * @param {string|null} [account]
 */
function buildInventoryReport(store, account = null) {
  const st = store.stats(account);
  const recentReal = store.listFiles({ account, includeIgnored: false, limit: 30 }).map((r) => ({
    account: r.account,
    fileId: r.file_id,
    name: r.name,
    mimeType: r.mime_type,
    folderPath: r.folder_path,
    modifiedTime: r.modified_time,
    ownedByMe: Boolean(r.owned_by_me),
    docKind: r.doc_kind || null,
    waymarkTemplate: r.waymark_template || null,
  }));
  return {
    ok: true,
    stats: st,
    recentReal,
  };
}

module.exports = {
  KNOWN_TESTS_FOLDER_ID,
  identifySpecialFolders,
  resolveFolderPaths,
  classifyIgnoreReason,
  crawlAccount,
  buildInventoryReport,
};
