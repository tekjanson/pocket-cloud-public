#!/usr/bin/env node
/**
 * Syncs ~/.cluster/data/cel-sheets/animation-ranking-waymark-rows.json into the
 * live native Waymark Progress Tracker sheet referenced by
 * ~/.cluster/data/cel-sheets/animation-ranking-waymark.json.
 * Never prints OAuth tokens or secrets.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { discoverAccounts, refreshTokenFile } = require("../shared/drive-indexer");

const CEL_ROOT = path.join(os.homedir(), ".cluster", "data", "cel-sheets");
const META_PATH = path.join(CEL_ROOT, "animation-ranking-waymark.json");
const ROWS_PATH = path.join(CEL_ROOT, "animation-ranking-waymark-rows.json");

export async function syncRankingToWaymark({ metaPath = META_PATH, rowsPath = ROWS_PATH } = {}) {
  if (!fs.existsSync(metaPath)) throw new Error(`Missing Waymark sheet metadata: ${metaPath}`);
  if (!fs.existsSync(rowsPath)) throw new Error(`Missing Waymark matrix rows: ${rowsPath}`);
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const rows = JSON.parse(fs.readFileSync(rowsPath, "utf8"));
  const spreadsheetId = String(meta.spreadsheetId || "").trim();
  if (!spreadsheetId) throw new Error("Missing spreadsheetId in animation-ranking-waymark.json");
  if (!Array.isArray(rows) || rows.length < 2) throw new Error("Ranking matrix rows are empty or invalid");

  const accts = await discoverAccounts();
  const preferredEmail = String(process.env.GOOGLE_ACCOUNT_EMAIL || "").trim();
  const acc = (preferredEmail && accts.find((a) => a.email === preferredEmail)) || accts[0];
  if (!acc || !acc.tokenPath) throw new Error("No Google OAuth account found in drive-indexer");
  const tokenRes = await refreshTokenFile(acc.tokenPath);
  const token = typeof tokenRes === "string" ? tokenRes : (tokenRes.accessToken || tokenRes.access_token || tokenRes.token);
  if (!token) throw new Error("Failed to obtain OAuth access token");

  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const clearResp = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/Sheet1!A1:E120:clear`,
    { method: "POST", headers, body: "{}" }
  );
  if (!clearResp.ok) {
    const txt = await clearResp.text().catch(() => "");
    throw new Error(`Sheets clear HTTP ${clearResp.status}: ${txt.slice(0, 200)}`);
  }

  const range = `Sheet1!A1:E${rows.length}`;
  const putResp = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ range, majorDimension: "ROWS", values: rows }),
    }
  );
  const putData = await putResp.json();
  if (!putResp.ok) {
    throw new Error(`Sheets PUT HTTP ${putResp.status}: ${JSON.stringify(putData).slice(0, 220)}`);
  }
  meta.updatedAt = new Date().toISOString();
  meta.lastRows = putData.updatedRows || rows.length;
  meta.lastCells = putData.updatedCells || 0;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  return {
    ok: true,
    spreadsheetId,
    waymarkUrl: meta.waymarkUrl,
    updatedRows: putData.updatedRows,
    updatedCells: putData.updatedCells,
    updatedRange: putData.updatedRange,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  syncRankingToWaymark()
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => { console.error("[sync-waymark error]", e.message || e); process.exit(1); });
}
