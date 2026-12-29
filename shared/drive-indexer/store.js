"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

let sqliteMod = null;
try {
  // Concatenate prefix so Node v16 static checks do not fail on node:sqlite
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

const DEFAULT_DB_PATH = path.join(
  os.homedir(),
  ".cluster",
  "data",
  "drive-indexer",
  "drive-index.db"
);

/**
 * Sanitize a user query into safe FTS5 prefix tokens.
 * @param {string} query
 * @returns {string}
 */
function buildFtsMatchExpr(query) {
  const tokens = String(query || "")
    .toLowerCase()
    .replace(/[^a-z0-9_:-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (!tokens.length) return "";
  return tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" OR ");
}

/**
 * Create a WAL-mode SQLite + FTS5 catalog store for full Google Drive indexing.
 * @param {string} [dbPath]
 */
function createDriveIndexStore(dbPath = DEFAULT_DB_PATH) {
  function isAvailable() {
    return Boolean(sqliteMod && typeof sqliteMod.DatabaseSync === "function" && dbPath);
  }

  function ensureSchema(db) {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS accounts (
        email TEXT PRIMARY KEY,
        token_path TEXT,
        scope TEXT,
        full_drive_scope INTEGER NOT NULL DEFAULT 0,
        start_page_token TEXT,
        last_scan_at TEXT,
        total_files INTEGER NOT NULL DEFAULT 0,
        real_files INTEGER NOT NULL DEFAULT 0,
        ignored_files INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS files (
        account TEXT NOT NULL,
        file_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        folder_path TEXT NOT NULL DEFAULT '',
        parents_json TEXT,
        size_bytes INTEGER,
        md5_or_version TEXT,
        created_time TEXT,
        modified_time TEXT,
        owned_by_me INTEGER NOT NULL DEFAULT 0,
        shared INTEGER NOT NULL DEFAULT 0,
        web_view_link TEXT,
        ignore_reason TEXT,
        extract_status TEXT NOT NULL DEFAULT 'pending',
        classify_status TEXT NOT NULL DEFAULT 'pending',
        trashed INTEGER NOT NULL DEFAULT 0,
        last_seen_at TEXT,
        PRIMARY KEY (account, file_id)
      );
      CREATE TABLE IF NOT EXISTS file_text (
        account TEXT NOT NULL,
        file_id TEXT NOT NULL,
        content_hash TEXT,
        extracted_text TEXT,
        page_count INTEGER,
        headers_json TEXT,
        tabs_json TEXT,
        extracted_at TEXT,
        PRIMARY KEY (account, file_id)
      );
      CREATE TABLE IF NOT EXISTS file_understanding (
        account TEXT NOT NULL,
        file_id TEXT NOT NULL,
        content_hash TEXT,
        doc_kind TEXT,
        summary TEXT,
        entities_json TEXT,
        tags_json TEXT,
        privacy_scope TEXT NOT NULL DEFAULT 'private',
        waymark_template TEXT,
        waymark_action TEXT,
        target_sheet_id TEXT,
        confidence REAL,
        classified_at TEXT,
        PRIMARY KEY (account, file_id)
      );
      CREATE INDEX IF NOT EXISTS idx_files_acct_state
        ON files(account, trashed, ignore_reason);
      CREATE INDEX IF NOT EXISTS idx_files_mime ON files(mime_type);
      CREATE INDEX IF NOT EXISTS idx_files_mod ON files(modified_time);
      CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
        account UNINDEXED,
        file_id UNINDEXED,
        name,
        folder_path,
        summary,
        extracted_text,
        tags
      );
    `);
  }

  function openDb({ readOnly = false } = {}) {
    if (!isAvailable()) {
      throw new Error("node:sqlite DatabaseSync unavailable in this runtime");
    }
    if (readOnly) {
      if (!fs.existsSync(dbPath)) return null;
      return new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new sqliteMod.DatabaseSync(dbPath);
    ensureSchema(db);
    return db;
  }

  function upsertAccount(acct) {
    if (!acct || !acct.email) throw new Error("upsertAccount requires email");
    const db = openDb();
    try {
      db.prepare(`
        INSERT INTO accounts (
          email, token_path, scope, full_drive_scope, start_page_token,
          last_scan_at, total_files, real_files, ignored_files
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(email) DO UPDATE SET
          token_path = COALESCE(excluded.token_path, accounts.token_path),
          scope = COALESCE(excluded.scope, accounts.scope),
          full_drive_scope = excluded.full_drive_scope,
          start_page_token = COALESCE(excluded.start_page_token, accounts.start_page_token),
          last_scan_at = COALESCE(excluded.last_scan_at, accounts.last_scan_at),
          total_files = excluded.total_files,
          real_files = excluded.real_files,
          ignored_files = excluded.ignored_files
      `).run(
        String(acct.email).trim().toLowerCase(),
        acct.tokenPath || null,
        acct.scope || null,
        acct.fullDriveScope ? 1 : 0,
        acct.startPageToken || null,
        acct.lastScanAt || new Date().toISOString(),
        Number(acct.totalFiles || 0),
        Number(acct.realFiles || 0),
        Number(acct.ignoredFiles || 0)
      );
    } finally {
      db.close();
    }
  }

  function getAccount(email) {
    const db = openDb({ readOnly: true });
    if (!db) return null;
    try {
      return (
        db
          .prepare("SELECT * FROM accounts WHERE email = ?")
          .get(String(email || "").trim().toLowerCase()) || null
      );
    } finally {
      db.close();
    }
  }

  function listAccounts() {
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      return db.prepare("SELECT * FROM accounts ORDER BY email ASC").all();
    } finally {
      db.close();
    }
  }

  function upsertFilesBatch(account, files = []) {
    const cleanAcct = String(account || "").trim().toLowerCase();
    if (!cleanAcct) throw new Error("upsertFilesBatch requires account");
    const db = openDb();
    const nowIso = new Date().toISOString();
    let insertedOrUpdated = 0;
    try {
      const selExisting = db.prepare(
        "SELECT md5_or_version, extract_status, classify_status FROM files " +
          "WHERE account = ? AND file_id = ?"
      );
      const stmt = db.prepare(`
        INSERT INTO files (
          account, file_id, name, mime_type, folder_path, parents_json,
          size_bytes, md5_or_version, created_time, modified_time,
          owned_by_me, shared, web_view_link, ignore_reason,
          extract_status, classify_status, trashed, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account, file_id) DO UPDATE SET
          name = excluded.name,
          mime_type = excluded.mime_type,
          folder_path = excluded.folder_path,
          parents_json = excluded.parents_json,
          size_bytes = excluded.size_bytes,
          md5_or_version = excluded.md5_or_version,
          created_time = excluded.created_time,
          modified_time = excluded.modified_time,
          owned_by_me = excluded.owned_by_me,
          shared = excluded.shared,
          web_view_link = excluded.web_view_link,
          ignore_reason = excluded.ignore_reason,
          extract_status = excluded.extract_status,
          classify_status = excluded.classify_status,
          trashed = excluded.trashed,
          last_seen_at = excluded.last_seen_at
      `);
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const f of files) {
          if (!f || !f.fileId) continue;
          const version = f.md5OrVersion || null;
          const prev = selExisting.get(cleanAcct, f.fileId);
          const sameVersion = Boolean(prev && prev.md5_or_version && prev.md5_or_version === version);
          const extractStatus = sameVersion ? prev.extract_status : "pending";
          const classifyStatus = sameVersion ? prev.classify_status : "pending";
          stmt.run(
            cleanAcct,
            String(f.fileId),
            String(f.name || "Untitled"),
            String(f.mimeType || "application/octet-stream"),
            String(f.folderPath || ""),
            JSON.stringify(Array.isArray(f.parents) ? f.parents : []),
            f.sizeBytes !== undefined && f.sizeBytes !== null ? Number(f.sizeBytes) : null,
            version,
            f.createdTime || null,
            f.modifiedTime || null,
            f.ownedByMe ? 1 : 0,
            f.shared ? 1 : 0,
            f.webViewLink || null,
            f.ignoreReason || null,
            extractStatus,
            classifyStatus,
            f.trashed ? 1 : 0,
            nowIso
          );
          insertedOrUpdated += 1;
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    } finally {
      db.close();
    }
    return { ok: true, count: insertedOrUpdated };
  }

  function markTrashed(account, fileId) {
    const db = openDb();
    try {
      const res = db
        .prepare("UPDATE files SET trashed = 1, last_seen_at = ? WHERE account = ? AND file_id = ?")
        .run(new Date().toISOString(), String(account).trim().toLowerCase(), String(fileId));
      return { ok: true, changes: res.changes || 0 };
    } finally {
      db.close();
    }
  }

  function upsertFileText(account, fileId, rec = {}) {
    const cleanAcct = String(account).trim().toLowerCase();
    const db = openDb();
    const nowIso = new Date().toISOString();
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(`
          INSERT INTO file_text (
            account, file_id, content_hash, extracted_text,
            page_count, headers_json, tabs_json, extracted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(account, file_id) DO UPDATE SET
            content_hash = excluded.content_hash,
            extracted_text = excluded.extracted_text,
            page_count = excluded.page_count,
            headers_json = excluded.headers_json,
            tabs_json = excluded.tabs_json,
            extracted_at = excluded.extracted_at
        `).run(
          cleanAcct,
          String(fileId),
          rec.contentHash || null,
          rec.extractedText || "",
          rec.pageCount !== undefined && rec.pageCount !== null ? Number(rec.pageCount) : null,
          JSON.stringify(Array.isArray(rec.headers) ? rec.headers : []),
          JSON.stringify(Array.isArray(rec.tabs) ? rec.tabs : []),
          rec.extractedAt || nowIso
        );
        db.prepare(
          "UPDATE files SET extract_status = ? WHERE account = ? AND file_id = ?"
        ).run(rec.status || "done", cleanAcct, String(fileId));
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    } finally {
      db.close();
    }
  }

  function upsertUnderstanding(account, fileId, rec = {}) {
    const cleanAcct = String(account).trim().toLowerCase();
    const db = openDb();
    const nowIso = new Date().toISOString();
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare(`
          INSERT INTO file_understanding (
            account, file_id, content_hash, doc_kind, summary, entities_json,
            tags_json, privacy_scope, waymark_template, waymark_action,
            target_sheet_id, confidence, classified_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(account, file_id) DO UPDATE SET
            content_hash = excluded.content_hash,
            doc_kind = excluded.doc_kind,
            summary = excluded.summary,
            entities_json = excluded.entities_json,
            tags_json = excluded.tags_json,
            privacy_scope = excluded.privacy_scope,
            waymark_template = excluded.waymark_template,
            waymark_action = excluded.waymark_action,
            target_sheet_id = excluded.target_sheet_id,
            confidence = excluded.confidence,
            classified_at = excluded.classified_at
        `).run(
          cleanAcct,
          String(fileId),
          rec.contentHash || null,
          rec.docKind || null,
          rec.summary || null,
          JSON.stringify(rec.entities || {}),
          JSON.stringify(Array.isArray(rec.tags) ? rec.tags : []),
          rec.privacyScope || "private",
          rec.waymarkTemplate || null,
          rec.waymarkAction || null,
          rec.targetSheetId || null,
          rec.confidence !== undefined && rec.confidence !== null ? Number(rec.confidence) : null,
          rec.classifiedAt || nowIso
        );
        db.prepare(
          "UPDATE files SET classify_status = ? WHERE account = ? AND file_id = ?"
        ).run(rec.status || "done", cleanAcct, String(fileId));
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    } finally {
      db.close();
    }
  }

  function rebuildFts() {
    const db = openDb();
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("DELETE FROM files_fts;");
        db.exec(`
          INSERT INTO files_fts (
            account, file_id, name, folder_path, summary, extracted_text, tags
          )
          SELECT
            f.account,
            f.file_id,
            f.name,
            f.folder_path,
            COALESCE(u.summary, ''),
            COALESCE(t.extracted_text, ''),
            COALESCE(u.tags_json, '')
          FROM files f
          LEFT JOIN file_text t
            ON t.account = f.account AND t.file_id = f.file_id
          LEFT JOIN file_understanding u
            ON u.account = f.account AND u.file_id = f.file_id
          WHERE f.trashed = 0;
        `);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      const row = db.prepare("SELECT COUNT(*) AS cnt FROM files_fts").get();
      return { ok: true, indexedCount: row ? Number(row.cnt) : 0 };
    } finally {
      db.close();
    }
  }

  function search(query, { account = null, mime = null, includeIgnored = false, limit = 25 } = {}) {
    const matchExpr = buildFtsMatchExpr(query);
    if (!matchExpr) return [];
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const lim = Math.max(1, Math.min(200, Number(limit) || 25));
      const rows = db
        .prepare(`
          SELECT
            f.account,
            f.file_id,
            f.name,
            f.mime_type,
            f.folder_path,
            f.modified_time,
            f.owned_by_me,
            f.web_view_link,
            f.ignore_reason,
            u.doc_kind,
            u.summary,
            u.waymark_template,
            u.privacy_scope,
            bm25(files_fts) AS rank
          FROM files_fts
          JOIN files f
            ON f.account = files_fts.account AND f.file_id = files_fts.file_id
          LEFT JOIN file_understanding u
            ON u.account = f.account AND u.file_id = f.file_id
          WHERE files_fts MATCH ?
            AND f.trashed = 0
            AND (? IS NULL OR f.account = ?)
            AND (? = 1 OR f.ignore_reason IS NULL)
            AND (? IS NULL OR LOWER(f.mime_type) LIKE '%' || LOWER(?) || '%')
          ORDER BY rank ASC, f.modified_time DESC
          LIMIT ?
        `)
        .all(
          matchExpr,
          account ? String(account).trim().toLowerCase() : null,
          account ? String(account).trim().toLowerCase() : null,
          includeIgnored ? 1 : 0,
          mime ? String(mime).trim() : null,
          mime ? String(mime).trim() : null,
          lim
        );
      return rows;
    } finally {
      db.close();
    }
  }

  function listFiles({ account = null, includeIgnored = false, mime = null, limit = 100 } = {}) {
    const db = openDb({ readOnly: true });
    if (!db) return [];
    try {
      const lim = Math.max(1, Math.min(1000, Number(limit) || 100));
      return db
        .prepare(`
          SELECT f.*, u.doc_kind, u.summary, u.waymark_template, u.privacy_scope
          FROM files f
          LEFT JOIN file_understanding u
            ON u.account = f.account AND u.file_id = f.file_id
          WHERE f.trashed = 0
            AND (? IS NULL OR f.account = ?)
            AND (? = 1 OR f.ignore_reason IS NULL)
            AND (? IS NULL OR LOWER(f.mime_type) LIKE '%' || LOWER(?) || '%')
          ORDER BY f.modified_time DESC
          LIMIT ?
        `)
        .all(
          account ? String(account).trim().toLowerCase() : null,
          account ? String(account).trim().toLowerCase() : null,
          includeIgnored ? 1 : 0,
          mime ? String(mime).trim() : null,
          mime ? String(mime).trim() : null,
          lim
        );
    } finally {
      db.close();
    }
  }

  function stats(account = null) {
    const db = openDb({ readOnly: true });
    if (!db) {
      return {
        exists: false,
        dbPath,
        accounts: [],
        totalFiles: 0,
        realFiles: 0,
        ignoredFiles: 0,
        byMime: [],
        topFolders: [],
        pendingExtract: 0,
        pendingClassify: 0,
      };
    }
    try {
      const acctFilter = account ? String(account).trim().toLowerCase() : null;
      const accounts = db
        .prepare("SELECT * FROM accounts WHERE (? IS NULL OR email = ?) ORDER BY email ASC")
        .all(acctFilter, acctFilter);
      const totals = db
        .prepare(`
          SELECT
            COUNT(*) AS totalFiles,
            SUM(CASE WHEN ignore_reason IS NULL THEN 1 ELSE 0 END) AS realFiles,
            SUM(CASE WHEN ignore_reason IS NOT NULL THEN 1 ELSE 0 END) AS ignoredFiles,
            SUM(CASE WHEN ignore_reason IS NULL AND extract_status = 'pending' THEN 1 ELSE 0 END) AS pendingExtract,
            SUM(CASE WHEN ignore_reason IS NULL AND classify_status = 'pending' THEN 1 ELSE 0 END) AS pendingClassify
          FROM files
          WHERE trashed = 0 AND (? IS NULL OR account = ?)
        `)
        .get(acctFilter, acctFilter);
      const byMime = db
        .prepare(`
          SELECT mime_type AS mimeType, COUNT(*) AS count
          FROM files
          WHERE trashed = 0 AND ignore_reason IS NULL AND (? IS NULL OR account = ?)
          GROUP BY mime_type
          ORDER BY count DESC
          LIMIT 20
        `)
        .all(acctFilter, acctFilter);
      const topFolders = db
        .prepare(`
          SELECT folder_path AS folderPath, COUNT(*) AS count
          FROM files
          WHERE trashed = 0 AND ignore_reason IS NULL
            AND mime_type != 'application/vnd.google-apps.folder'
            AND (? IS NULL OR account = ?)
          GROUP BY folder_path
          ORDER BY count DESC
          LIMIT 20
        `)
        .all(acctFilter, acctFilter);
      const byIgnore = db
        .prepare(`
          SELECT ignore_reason AS reason, COUNT(*) AS count
          FROM files
          WHERE trashed = 0 AND ignore_reason IS NOT NULL AND (? IS NULL OR account = ?)
          GROUP BY ignore_reason
          ORDER BY count DESC
        `)
        .all(acctFilter, acctFilter);
      return {
        exists: true,
        dbPath,
        accounts,
        totalFiles: Number(totals?.totalFiles || 0),
        realFiles: Number(totals?.realFiles || 0),
        ignoredFiles: Number(totals?.ignoredFiles || 0),
        pendingExtract: Number(totals?.pendingExtract || 0),
        pendingClassify: Number(totals?.pendingClassify || 0),
        byMime,
        topFolders,
        byIgnore,
      };
    } finally {
      db.close();
    }
  }

  return {
    dbPath,
    isAvailable,
    upsertAccount,
    getAccount,
    listAccounts,
    upsertFilesBatch,
    markTrashed,
    upsertFileText,
    upsertUnderstanding,
    rebuildFts,
    search,
    listFiles,
    stats,
  };
}

module.exports = {
  DEFAULT_DB_PATH,
  buildFtsMatchExpr,
  createDriveIndexStore,
};
