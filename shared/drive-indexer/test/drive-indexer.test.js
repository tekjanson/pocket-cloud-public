"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createDriveIndexStore,
  extractCodeFromInput,
  hasFullDriveScope,
  buildAuthUrl,
  identifySpecialFolders,
  resolveFolderPaths,
  classifyIgnoreReason,
  crawlAccount,
  buildInventoryReport,
} = require("../index");

test("auth helpers parse callback URLs, build URLs, and distinguish drive.readonly from drive.file", () => {
  assert.equal(extractCodeFromInput("4/0A-raw-code"), "4/0A-raw-code");
  assert.equal(
    extractCodeFromInput("https://example.com/waymark/auth/callback?code=4%2F0A-url-code&scope=drive"),
    "4/0A-url-code"
  );
  assert.throws(() => extractCodeFromInput("https://example.com/waymark/auth/callback?error=access_denied"));

  assert.equal(hasFullDriveScope("https://www.googleapis.com/auth/drive.file openid"), false);
  assert.equal(hasFullDriveScope("https://www.googleapis.com/auth/drive.readonly openid"), true);
  assert.equal(hasFullDriveScope("https://www.googleapis.com/auth/drive email"), true);

  const url = buildAuthUrl({
    clientId: "cid-123",
    redirectUri: "http://127.0.0.1:8485/callback",
    loginHint: "owner@example.com",
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("client_id"), "cid-123");
  assert.equal(parsed.searchParams.get("access_type"), "offline");
  assert.equal(parsed.searchParams.get("login_hint"), "owner@example.com");
});

test("store and crawler perform full crawl, FTS5 search, md5 version tracking, and incremental changes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "drive-indexer-test-"));
  const dbPath = path.join(tmpDir, "drive-index.db");
  const store = createDriveIndexStore(dbPath);
  assert.equal(store.isAvailable(), true);

  const mockFiles = [
    { id: "root_wm", name: "Waymark", mimeType: "application/vnd.google-apps.folder", parents: ["0ADroot"] },
    { id: "ci_dir", name: "feature/test — 2026-04-10", mimeType: "application/vnd.google-apps.folder", parents: ["0ADroot"] },
    { id: "ex_dir", name: "Examples", mimeType: "application/vnd.google-apps.folder", parents: ["0ADroot"] },
    {
      id: "doc_1",
      name: "2025 Tax Return W2",
      mimeType: "application/pdf",
      parents: ["root_wm"],
      md5Checksum: "aaa111",
      modifiedTime: "2026-12-01T10:00:00Z",
      ownedByMe: true,
    },
    {
      id: "ci_sheet",
      name: "Budget Tests",
      mimeType: "application/vnd.google-apps.spreadsheet",
      parents: ["ci_dir"],
      version: "1",
      modifiedTime: "2026-04-10T10:00:00Z",
    },
    {
      id: "ex_sheet",
      name: "Monthly Budget",
      mimeType: "application/vnd.google-apps.spreadsheet",
      parents: ["ex_dir"],
      version: "1",
      modifiedTime: "2026-03-01T10:00:00Z",
    },
    {
      id: "dot_cfg",
      name: ".waymark-index",
      mimeType: "application/json",
      parents: ["root_wm"],
      md5Checksum: "dot1",
      modifiedTime: "2026-11-01T10:00:00Z",
    },
  ];

  const { ciFolderIds, exampleFolderIds } = identifySpecialFolders(mockFiles);
  const paths = resolveFolderPaths(mockFiles);
  assert.equal(paths.get("doc_1"), "Waymark");
  assert.equal(classifyIgnoreReason(mockFiles[3], paths.get("doc_1"), ciFolderIds, exampleFolderIds), null);
  assert.equal(classifyIgnoreReason(mockFiles[4], paths.get("ci_sheet"), ciFolderIds, exampleFolderIds), "ci_test_artifact");
  assert.equal(classifyIgnoreReason(mockFiles[5], paths.get("ex_sheet"), ciFolderIds, exampleFolderIds), "waymark_example");
  assert.equal(classifyIgnoreReason(mockFiles[6], paths.get("dot_cfg"), ciFolderIds, exampleFolderIds), "waymark_internal");

  const account = {
    email: "owner@example.com",
    accessToken: "mock-token",
    scope: "https://www.googleapis.com/auth/drive.readonly",
    fullDriveScope: true,
  };

  const fullResult = await crawlAccount(store, account, {
    full: true,
    fetchJson: async (url) => {
      if (url.includes("/changes/startPageToken")) return { startPageToken: "tok-10" };
      if (url.includes("/drive/v3/files")) return { files: mockFiles };
      throw new Error("Unexpected URL: " + url);
    },
  });

  assert.equal(fullResult.mode, "full");
  assert.equal(fullResult.totalFiles, 7);
  assert.equal(fullResult.realFiles, 2);
  assert.equal(fullResult.ignoredFiles, 5);

  store.upsertFileText("owner@example.com", "doc_1", {
    contentHash: "aaa111",
    extractedText: "Form W-2 Wage and Tax Statement Employer Acme Corp",
  });
  store.upsertUnderstanding("owner@example.com", "doc_1", {
    contentHash: "aaa111",
    docKind: "tax_doc",
    summary: "2025 W-2 wage statement",
    tags: ["tax", "w2"],
    privacyScope: "vault",
    waymarkTemplate: "ledger",
  });
  store.rebuildFts();

  const hits = store.search("Acme", { account: "owner@example.com" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file_id, "doc_1");
  assert.equal(hits[0].doc_kind, "tax_doc");

  // Incremental changes crawl: doc_1 unchanged version, add doc_2, trash dot_cfg
  const incResult = await crawlAccount(store, account, {
    full: false,
    fetchJson: async (url) => {
      if (url.includes("/drive/v3/changes?")) {
        return {
          newStartPageToken: "tok-11",
          changes: [
            {
              fileId: "doc_2",
              file: {
                id: "doc_2",
                name: "Chase Statement Nov 2026.pdf",
                mimeType: "application/pdf",
                parents: ["root_wm"],
                md5Checksum: "bbb222",
                modifiedTime: "2026-12-05T10:00:00Z",
              },
            },
            { fileId: "dot_cfg", removed: true },
          ],
        };
      }
      throw new Error("Unexpected URL: " + url);
    },
  });

  assert.equal(incResult.mode, "incremental");
  assert.equal(incResult.startPageToken, "tok-11");
  assert.equal(incResult.trashedCount, 1);
  assert.equal(incResult.realFiles, 3);

  const report = buildInventoryReport(store, "owner@example.com");
  assert.equal(report.ok, true);
  assert.equal(report.recentReal[0].fileId, "doc_2");

  // Verify Knowledge Graph drive-catalog collector integration
  const { KnowledgeGraphStore, standards: { collectorRegistry } } = require("../../knowledge-graph");
  const kgStore = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "kg.json") });
  kgStore.ensureLoaded();
  kgStore.upsertNode({ id: "app:waymark", type: "app", label: "waymark" });

  const skipRes = await collectorRegistry.runCollectors(kgStore, {
    only: ["drive-catalog"],
    driveIndexDbPath: path.join(tmpDir, "nonexistent.db"),
  });
  assert.equal(skipRes["drive-catalog"].skipped, true);

  const runRes = await collectorRegistry.runCollectors(kgStore, {
    only: ["drive-catalog"],
    driveIndexDbPath: dbPath,
  });
  assert.equal(runRes["drive-catalog"].ok, true);
  assert.equal(runRes["drive-catalog"].folderCount, 1);
  assert.equal(runRes["drive-catalog"].documentCount, 2);
  assert.ok(kgStore.getNode("integration:google-drive"));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
