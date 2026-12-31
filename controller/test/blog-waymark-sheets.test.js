"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

const {
  CHECKLIST_HEADERS,
  WORKBENCH_HEADERS,
  SETUP_CHECKLIST_STEPS,
  loadBlogConfig,
  ensureBlogSetupChecklist,
  syncSetupChecklistStatus,
  ensureDistributionWorkbench,
  syncDistributionWorkbench,
  generateIndexNowKey,
  verifyIndexNowKey,
} = require("../lib/blog-waymark-sheets");

describe("blog-waymark-sheets setup checklist & content workbench", () => {
  it("idempotently creates Waymark checklist and syncs verified steps without unchecking manual rows", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-wm-sheets-"));
    const configPath = path.join(tmpDir, "blog-config.json");
    const sheetStore = new Map();
    let createCalls = 0;

    const mockFetch = async (url, opts = {}) => {
      if (url.includes("/drive/v3/files")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ files: [] }) };
      }
      if (url === "https://sheets.googleapis.com/v4/spreadsheets" && opts.method === "POST") {
        createCalls += 1;
        const id = "sheet-checklist-001";
        sheetStore.set(id, []);
        return { ok: true, status: 200, text: async () => JSON.stringify({ spreadsheetId: id }) };
      }
      if (url.includes("/values/Sheet1!A1:append") && opts.method === "POST") {
        const body = JSON.parse(opts.body);
        sheetStore.set("sheet-checklist-001", body.values);
        return { ok: true, status: 200, text: async () => "{}" };
      }
      if (url.includes("/spreadsheets/sheet-checklist-001?fields=")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ spreadsheetId: "sheet-checklist-001" }) };
      }
      if (url.includes("/spreadsheets/sheet-checklist-001/values/Sheet1!A1:J50")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ values: sheetStore.get("sheet-checklist-001") }) };
      }
      if (url.includes("/spreadsheets/sheet-checklist-001/values:batchUpdate")) {
        const rows = sheetStore.get("sheet-checklist-001");
        const body = JSON.parse(opts.body);
        for (const d of body.data) {
          const m = d.range.match(/!B(\d+)/);
          if (m) rows[Number(m[1]) - 1][1] = d.values[0][0];
        }
        return { ok: true, status: 200, text: async () => "{}" };
      }
      return { ok: false, status: 404, text: async () => "{}" };
    };

    try {
      const first = await ensureBlogSetupChecklist({ token: "tok", fetchFn: mockFetch, configPath });
      assert.equal(first.created, true);
      assert.equal(first.sheetId, "sheet-checklist-001");
      assert.ok(first.url.includes("/waymark/#/sheet/sheet-checklist-001"));
      assert.equal(createCalls, 1);

      const rows = sheetStore.get("sheet-checklist-001");
      assert.deepEqual(rows[0], CHECKLIST_HEADERS);
      assert.equal(rows.length, SETUP_CHECKLIST_STEPS.length + 1);

      // Re-running must reuse config and avoid creating duplicates
      const second = await ensureBlogSetupChecklist({ token: "tok", fetchFn: mockFetch, configPath });
      assert.equal(second.created, false);
      assert.equal(createCalls, 1);
      assert.equal(loadBlogConfig(configPath).checklistSheetId, "sheet-checklist-001");

      // Simulate user manually marking GSC step done (row index 5 => sheetRow 6)
      rows[5][1] = "done";

      const synced = await syncSetupChecklistStatus({
        token: "tok",
        checklistSheetId: "sheet-checklist-001",
        tier1Status: {
          platforms: {
            bluesky: { connected: true },
            devto: { connected: false },
            hashnode: { connected: true },
          },
          ledgerEntries: [{ docId: "d1", platform: "bluesky" }],
        },
        indexNowOk: true,
        fetchFn: mockFetch,
        configPath,
      });

      assert.equal(synced.ok, true);
      assert.equal(rows[1][1], "done"); // bluesky
      assert.equal(rows[2][1], "todo"); // devto
      assert.equal(rows[3][1], "done"); // hashnode
      assert.equal(rows[4][1], "done"); // indexnow
      assert.equal(rows[5][1], "done"); // manual GSC preserved
      assert.equal(rows[9][1], "done"); // first_promote
      assert.equal(synced.doneCount, 5);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("creates Content Workbench with marketing headers, dedupes Post+Platform, and upgrades Ready to Posted", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-wm-wb-"));
    const configPath = path.join(tmpDir, "blog-config.json");
    const wbRows = [];

    const mockFetch = async (url, opts = {}) => {
      if (url.includes("/drive/v3/files")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ files: [] }) };
      }
      if (url === "https://sheets.googleapis.com/v4/spreadsheets" && opts.method === "POST") {
        return { ok: true, status: 200, text: async () => JSON.stringify({ spreadsheetId: "sheet-wb-001" }) };
      }
      if (url.includes("/values/Sheet1!A1:append")) {
        const body = JSON.parse(opts.body);
        wbRows.push(...body.values);
        return { ok: true, status: 200, text: async () => "{}" };
      }
      if (url.includes("/spreadsheets/sheet-wb-001?fields=")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ spreadsheetId: "sheet-wb-001" }) };
      }
      if (url.includes("/spreadsheets/sheet-wb-001/values/Sheet1!A1:K500")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ values: wbRows }) };
      }
      if (url.includes("/spreadsheets/sheet-wb-001/values:batchUpdate")) {
        const body = JSON.parse(opts.body);
        for (const d of body.data) {
          const m = d.range.match(/!C(\d+):E(\d+)/);
          if (m) {
            const r = wbRows[Number(m[1]) - 1];
            r[2] = d.values[0][0];
            r[3] = d.values[0][1];
            r[4] = d.values[0][2];
          }
          const lm = d.range.match(/!J(\d+)/);
          if (lm) {
            wbRows[Number(lm[1]) - 1][9] = d.values[0][0];
          }
        }
        return { ok: true, status: 200, text: async () => "{}" };
      }
      if (url.includes("/values/Sheet1!A:K:append")) {
        const body = JSON.parse(opts.body);
        wbRows.push(...body.values);
        return { ok: true, status: 200, text: async () => "{}" };
      }
      return { ok: false, status: 404, text: async () => "{}" };
    };

    try {
      const wb = await ensureDistributionWorkbench({ token: "tok", fetchFn: mockFetch, configPath });
      assert.equal(wb.created, true);
      assert.deepEqual(wbRows[0], WORKBENCH_HEADERS);

      // Seed an existing Ready row for Dev.to that should upgrade to Posted
      wbRows.push(["Post One", "Dev.to", "Ready", "AI", "", "", "", "", "", "", ""]);

      const sync1 = await syncDistributionWorkbench({
        token: "tok",
        workbenchSheetId: wb.sheetId,
        posts: [{ docId: "doc1", title: "Post One", category: "AI" }],
        ledgerEntries: [
          { docId: "doc1", platform: "devto", title: "Post One", remoteUrl: "https://dev.to/u/p1", postedAt: "2026-12-10T10:00:00Z" },
          { docId: "doc1", platform: "bluesky", title: "Post One", remoteUrl: "https://bsky.app/profile/x/post/1", postedAt: "2026-12-10T10:00:00Z" },
        ],
        launchKits: [
          {
            title: "Post One",
            category: "AI",
            canonicalUrl: "https://example.com/waymark/public/1/post/doc1",
            excerpt: "Testing workbench queue hooks.",
            shareLinks: [
              { id: "hn", name: "Hacker News", url: "https://news.ycombinator.com/submitlink?u=1" },
              { id: "r-selfhosted", name: "Reddit r/selfhosted", url: "https://www.reddit.com/r/selfhosted/submit?url=1" },
            ],
          },
        ],
        fetchFn: mockFetch,
        configPath,
      });

      assert.equal(sync1.updatedCount, 1);
      assert.equal(sync1.addedCount, 3); // Bluesky Posted + Hacker News Ready + r/selfhosted Ready
      assert.equal(wbRows[1][2], "Posted");
      assert.equal(wbRows[1][9], "https://dev.to/u/p1");

      // Second sync with same data must be completely idempotent
      const sync2 = await syncDistributionWorkbench({
        token: "tok",
        workbenchSheetId: wb.sheetId,
        posts: [{ docId: "doc1", title: "Post One", category: "AI" }],
        ledgerEntries: [
          { docId: "doc1", platform: "devto", title: "Post One", remoteUrl: "https://dev.to/u/p1", postedAt: "2026-12-10T10:00:00Z" },
          { docId: "doc1", platform: "bluesky", title: "Post One", remoteUrl: "https://bsky.app/profile/x/post/1", postedAt: "2026-12-10T10:00:00Z" },
        ],
        launchKits: [
          {
            title: "Post One",
            category: "AI",
            canonicalUrl: "https://example.com/waymark/public/1/post/doc1",
            excerpt: "Testing workbench queue hooks.",
            shareLinks: [
              { id: "hn", name: "Hacker News", url: "https://news.ycombinator.com/submitlink?u=1" },
              { id: "r-selfhosted", name: "Reddit r/selfhosted", url: "https://www.reddit.com/r/selfhosted/submit?url=1" },
            ],
          },
        ],
        fetchFn: mockFetch,
        configPath,
      });
      assert.equal(sync2.addedCount, 0);
      assert.equal(sync2.updatedCount, 0);
      assert.equal(sync2.skippedCount, 4);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("syncs verified steps into a native Waymark guide sheet using Slide and Status (col G) without corrupting titles", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-wm-guide-"));
    const configPath = path.join(tmpDir, "blog-config.json");
    const guideRows = [
      ["Guide", "Slide", "Objective", "Instruction", "Visual", "Duration", "Status", "Parts", "Checklist", "Warning"],
      ["Stage 1: Brand Prep", "Scope Lock: Skipped & Isolated Accounts", "Exclude personal", "Skip LinkedIn", "", "1 min", "Done", "", "", ""],
      ["Stage 4: Vault & API Sync", "Connect Bluesky Account & App Password", "Bluesky", "Signup", "", "3 min", "Ready", "", "", ""],
      ["Stage 4: Vault & API Sync", "Connect Dev.to Account & Forem API Key", "Dev.to", "Signup", "", "3 min", "Ready", "", "", ""],
      ["Stage 4: Vault & API Sync", "Connect Hashnode Account, Publication & PAT", "Hashnode", "Signup", "", "4 min", "Ready", "", "", ""],
      ["Stage 4: Vault & API Sync", "Verify IndexNow Key File on example.com", "IndexNow", "Verify", "", "2 min", "Ready", "", "", ""],
      ["Stage 4: Vault & API Sync", "Run First Cross-Post (blog promote --latest 2)", "Promote", "Run", "", "3 min", "Ready", "", "", ""],
      ["Stage 4: Vault & API Sync", "Submit Sitemaps to Google Search Console", "GSC", "Submit", "", "2 min", "Ready", "", "", ""],
    ];
    const updatedRanges = [];

    const mockFetch = async (url, opts = {}) => {
      if (url.includes("/spreadsheets/sheet-guide-001/values/Sheet1!A1:J50")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ values: guideRows }) };
      }
      if (url.includes("/spreadsheets/sheet-guide-001/values:batchUpdate")) {
        const body = JSON.parse(opts.body);
        for (const d of body.data) {
          updatedRanges.push({ range: d.range, value: d.values[0][0] });
          const m = d.range.match(/!G(\d+)/);
          if (m) guideRows[Number(m[1]) - 1][6] = d.values[0][0];
        }
        return { ok: true, status: 200, text: async () => "{}" };
      }
      return { ok: false, status: 404, text: async () => "{}" };
    };

    try {
      const synced = await syncSetupChecklistStatus({
        token: "tok",
        checklistSheetId: "sheet-guide-001",
        tier1Status: {
          platforms: {
            bluesky: { connected: true },
            devto: { connected: true },
            hashnode: { connected: true },
          },
          ledgerEntries: [{ docId: "d1", platform: "bluesky" }],
        },
        indexNowOk: true,
        fetchFn: mockFetch,
        configPath,
      });

      assert.equal(synced.ok, true);
      assert.equal(synced.doneCount, 6);
      assert.deepEqual(updatedRanges.map((u) => u.range), [
        "Sheet1!G3",
        "Sheet1!G4",
        "Sheet1!G5",
        "Sheet1!G6",
        "Sheet1!G7",
      ]);
      assert.ok(updatedRanges.every((u) => u.value === "Done"));
      assert.equal(guideRows[1][6], "Done"); // pre-existing Done preserved
      assert.equal(guideRows[2][1], "Connect Bluesky Account & App Password");
      assert.equal(guideRows[3][1], "Connect Dev.to Account & Forem API Key");
      assert.equal(guideRows[4][1], "Connect Hashnode Account, Publication & PAT");
      assert.equal(guideRows[5][1], "Verify IndexNow Key File on example.com");
      assert.equal(guideRows[6][1], "Run First Cross-Post (blog promote --latest 2)");
      assert.equal(guideRows[7][6], "Ready"); // GSC untouched
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("generates and verifies IndexNow keys", async () => {
    const key = generateIndexNowKey();
    assert.match(key, /^[a-f0-9]{32}$/);
    const okRes = await verifyIndexNowKey({
      key,
      fetchFn: async (url) => {
        assert.equal(url, `https://example.com/${key}.txt`);
        return { ok: true, status: 200, text: async () => `${key}\n` };
      },
    });
    assert.equal(okRes.ok, true);

    const badRes = await verifyIndexNowKey({
      key,
      fetchFn: async () => ({ ok: false, status: 404, text: async () => "Not found" }),
    });
    assert.equal(badRes.ok, false);
  });
});
