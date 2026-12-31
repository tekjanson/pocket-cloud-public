"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

const {
  DEFAULT_BLOG_SHEET_ID,
  DEFAULT_SOCIAL_SHEET_ID,
  resolveCliSiteOrigin,
  parseBlogSheetRows,
  resolvePostSelection,
  preflightPostForPublish,
  buildLaunchKit,
  formatLaunchKitMarkdown,
  hasSitePulseSyndication,
  publishPosts,
  promotePosts,
  backfillPosts,
} = require("../lib/blog");

const SAMPLE_SHEET_VALUES = [
  ["Title", "Doc", "Date", "Author", "Category", "Status", "Photo"],
  [
    "I Built Tom Riddle's Diary for Real",
    "https://docs.google.com/document/d/1R3C0fWAvOWhCjfTFFYveuvFH6WMll3FZLazL8i_OI8E/edit",
    "2026-12-07",
    "Alex Rivera",
    "Pocket Cloud",
    "Published",
    "https://drive.google.com/thumbnail?id=1xUkI-gmsMAh26VkHbmmSKyr-ggNDRw6H&sz=w1280",
  ],
  [
    "Human in Production: Why Copy-Not-Cut Beats Human-in-the-Loop",
    "https://docs.google.com/document/d/1AvMp4Mgri4e_x60Po4pQmN5MuoJdXo21fTBDiwKScAk/edit",
    "2026-12-09",
    "Alex Rivera",
    "AI Architecture",
    "Draft",
    "https://drive.google.com/thumbnail?id=13RmVMWzdHMd56y_VgMqTq42mLs2JdOPy&sz=w1280",
  ],
  [
    "Calling My Cluster: How AI, Pocket Cloud, and Pocket Call Unlocked Creative Freedom",
    "https://docs.google.com/document/d/11pEQvv8I_7-KB6aF6rgHNBf69OcjT01mG2h8mG0Tj_w/edit",
    "2026-12-09",
    "Alex Rivera",
    "Pocket Cloud",
    "Draft",
    "https://drive.google.com/thumbnail?id=1XkgA-j-pgRoHDDqMoTxVHbFNorOxH6iB&sz=w1280",
  ],
];

describe("controller/lib/blog helpers", () => {
  it("parses sheet rows and resolves selection by --all-drafts, --latest, row, docId, and title", () => {
    const posts = parseBlogSheetRows(SAMPLE_SHEET_VALUES);
    assert.equal(posts.length, 3);
    assert.equal(posts[0].sheetRow, 2);
    assert.equal(posts[0].published, true);
    assert.equal(posts[1].published, false);
    assert.equal(posts[1].docId, "1AvMp4Mgri4e_x60Po4pQmN5MuoJdXo21fTBDiwKScAk");

    const drafts = resolvePostSelection(posts, [], { allDrafts: true });
    assert.equal(drafts.length, 2);
    assert.deepEqual(drafts.map((p) => p.sheetRow), [3, 4]);

    const latest = resolvePostSelection(posts, [], { latest: 1 });
    assert.equal(latest.length, 1);
    assert.equal(latest[0].sheetRow, 2);

    const bySelectors = resolvePostSelection(posts, ["4", "Human in Production", "11pEQvv8I_7-KB6aF6rgHNBf69OcjT01mG2h8mG0Tj_w"]);
    assert.equal(bySelectors.length, 2);
    assert.deepEqual(bySelectors.map((p) => p.sheetRow), [4, 3]);
  });

  it("enforces photo requirement in preflight and auto-grants anyone:reader on Google Doc", async () => {
    const calls = [];
    const mockFetch = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || "GET", body: opts.body });
      if (url.includes("drive.google.com/thumbnail")) {
        return { ok: true, status: 200 };
      }
      if (url.includes("/permissions") && opts.method === "POST") {
        return { ok: true, status: 200, text: async () => "{}" };
      }
      if (url.includes("drive/v3/files/")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ permissions: [] }) };
      }
      return { ok: true, status: 200, text: async () => "{}" };
    };

    const missingPhoto = await preflightPostForPublish(
      { docId: "1AvMp4Mgri4e_x60Po4pQmN5MuoJdXo21fTBDiwKScAk", photo: "" },
      { token: "tok", fetchFn: mockFetch }
    );
    assert.equal(missingPhoto.ok, false);
    assert.ok(missingPhoto.issues.some((i) => i.includes("missing Photo")));

    const valid = await preflightPostForPublish(
      {
        docId: "1AvMp4Mgri4e_x60Po4pQmN5MuoJdXo21fTBDiwKScAk",
        photo: "https://drive.google.com/thumbnail?id=13RmVMWzdHMd56y_VgMqTq42mLs2JdOPy&sz=w1280",
      },
      { token: "tok", fetchFn: mockFetch }
    );
    assert.equal(valid.ok, true);
    assert.equal(valid.grantedPublicReader, true);
    assert.ok(calls.some((c) => c.method === "POST" && c.url.includes("/permissions")));
  });

  it("builds topic-aware launch kits without leaking private data", { skip: !hasSitePulseSyndication }, () => {
    const posts = parseBlogSheetRows(SAMPLE_SHEET_VALUES);
    const kit = buildLaunchKit(posts[1], {
      excerpt: "Put humans in production instead of synthetic 300-row staging queues.",
    });
    assert.ok(kit.canonicalUrl.endsWith("/1AvMp4Mgri4e_x60Po4pQmN5MuoJdXo21fTBDiwKScAk"));
    assert.ok(kit.shareLinks.some((l) => l.id === "hn"));
    assert.ok(kit.shareLinks.some((l) => l.id === "r-localllama"));
    const md = formatLaunchKitMarkdown(kit);
    assert.ok(md.includes("canonical_url"));
    assert.ok(md.includes("Human in Production"));
    assert.equal(md.includes("@gmail.com"), false);
  });

  it("resolves CLI siteOrigin from flag, env, blog-config.json, then default", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-blog-origin-"));
    const cfgPath = path.join(tmpDir, "blog-config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ siteOrigin: "https://blog.example.com/" }));
    try {
      assert.equal(resolveCliSiteOrigin({ "--site-origin": "https://flag.test/" }, { SITE_ORIGIN: "https://env.test" }, cfgPath), "https://flag.test");
      assert.equal(resolveCliSiteOrigin({}, { SITE_ORIGIN: "https://env.test/" }, cfgPath), "https://env.test");
      assert.equal(resolveCliSiteOrigin({}, {}, cfgPath), "https://blog.example.com");
      assert.equal(resolveCliSiteOrigin({}, {}, path.join(tmpDir, "missing.json")), "https://example.com");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("controller/lib/blog publish + promote orchestration", { skip: !hasSitePulseSyndication }, () => {
  it("publishes drafts, announces idempotently to Public Social, pings Site Pulse, verifies SSR/feed, and writes Launch Kits", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-blog-test-"));
    const socialRows = [
      ["Post", "Author", "Date", "Category", "Mood", "Link"],
      [
        "Already announced",
        "Alex Rivera",
        "2026-12-07",
        "launch",
        "excited",
        `https://example.com/waymark/public/${DEFAULT_BLOG_SHEET_ID}/post/1R3C0fWAvOWhCjfTFFYveuvFH6WMll3FZLazL8i_OI8E`,
      ],
    ];
    let batchUpdateCount = 0;
    let appendCount = 0;
    let notifyCount = 0;
    let sitePulsePingCount = 0;
    let graphSynced = false;

    const mockFetch = async (url, opts = {}) => {
      if (url.includes(`/spreadsheets/${DEFAULT_BLOG_SHEET_ID}/values/Sheet1!A1:G200`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ values: SAMPLE_SHEET_VALUES }) };
      }
      if (url.includes(`/spreadsheets/${DEFAULT_BLOG_SHEET_ID}/values:batchUpdate`)) {
        batchUpdateCount += 1;
        return { ok: true, status: 200, text: async () => "{}" };
      }
      if (url.includes(`/spreadsheets/${DEFAULT_SOCIAL_SHEET_ID}/values/Sheet1!A1:H200`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ values: socialRows }) };
      }
      if (url.includes(`/spreadsheets/${DEFAULT_SOCIAL_SHEET_ID}/values/Sheet1!A:F:append`)) {
        appendCount += 1;
        const body = JSON.parse(opts.body);
        for (const r of body.values) socialRows.push(r);
        return { ok: true, status: 200, text: async () => "{}" };
      }
      if (url.includes("drive.google.com/thumbnail")) {
        return { ok: true, status: 200 };
      }
      if (url.includes("drive/v3/files/")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ permissions: [{ type: "anyone", role: "reader" }] }) };
      }
      if (url.includes("docs.googleapis.com/v1/documents/")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              title: "Mock Post",
              body: {
                content: [
                  {
                    paragraph: {
                      paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
                      elements: [{ textRun: { content: "This is a clean opening paragraph with enough detail for an excerpt across feeds." } }],
                    },
                  },
                ],
              },
            }),
        };
      }
      if (url.includes("/api/public-blog/notify")) {
        notifyCount += 1;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url.includes("/api/syndication/ping")) {
        sitePulsePingCount += 1;
        return { ok: true, status: 200, json: async () => ({ ok: true, report: { urlCount: 5, results: [] } }) };
      }
      if (url.endsWith("/feed.json")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              { url: `https://example.com/waymark/public/${DEFAULT_BLOG_SHEET_ID}/post/1AvMp4Mgri4e_x60Po4pQmN5MuoJdXo21fTBDiwKScAk` },
              { url: `https://example.com/waymark/public/${DEFAULT_BLOG_SHEET_ID}/post/11pEQvv8I_7-KB6aF6rgHNBf69OcjT01mG2h8mG0Tj_w` },
            ],
          }),
        };
      }
      if (url.endsWith("/sitemap.xml")) {
        return {
          ok: true,
          status: 200,
          text: async () => "<urlset>1AvMp4Mgri4e_x60Po4pQmN5MuoJdXo21fTBDiwKScAk 11pEQvv8I_7-KB6aF6rgHNBf69OcjT01mG2h8mG0Tj_w</urlset>",
        };
      }
      if (url.includes("/public/") && url.includes("/post/")) {
        return {
          ok: true,
          status: 200,
          text: async () => '<html><head><meta property="og:title" content="Test"><meta property="og:image" content="https://img"></head></html>',
        };
      }
      return { ok: true, status: 200, text: async () => "{}" };
    };

    try {
      const res = await publishPosts({
        allDrafts: true,
        promote: true,
        kitOut: tmpDir,
        token: "mock-token",
        fetchFn: mockFetch,
        syncGraphFn: async () => {
          graphSynced = true;
        },
      });

      assert.equal(res.publishedCount, 2);
      assert.equal(batchUpdateCount, 1);
      assert.equal(notifyCount, 1);
      assert.equal(sitePulsePingCount, 1);
      assert.equal(appendCount, 1);
      assert.equal(res.promotion.social.added.length, 2);
      assert.equal(graphSynced, true);
      assert.equal(res.promotion.verification.every((v) => v.httpStatus === 200 && v.hasOgTitle && v.inFeed && v.inSitemap), true);
      assert.equal(res.promotion.launchKits.length, 2);
      assert.equal(fs.existsSync(res.promotion.launchKits[0].mdPath), true);

      // Run promotePosts a second time — Public Social must NOT append duplicates
      const secondPromote = await promotePosts({
        posts: res.posts,
        kitOut: tmpDir,
        token: "mock-token",
        fetchFn: mockFetch,
      });
      assert.equal(appendCount, 1);
      assert.equal(secondPromote.social.added.length, 0);
      assert.equal(secondPromote.social.alreadyPresent.length, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("backfillPosts selects up to --limit unposted published articles and passes indexNowKey into direct syndication", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-backfill-test-"));
    const ledgerPath = path.join(tmpDir, "ledger.json");
    const configPath = path.join(tmpDir, "blog-config.json");
    fs.writeFileSync(configPath, JSON.stringify({ indexNowKey: "key1234567890abcdef" }));
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        entries: {
          "1AvMp4Mgri4e_x60Po4pQmN5MuoJdXo21fTBDiwKScAk:devto": {
            docId: "1AvMp4Mgri4e_x60Po4pQmN5MuoJdXo21fTBDiwKScAk",
            platform: "devto",
            remoteUrl: "https://dev.to/u/already",
          },
        },
      })
    );

    const allPublishedValues = [
      ["Title", "Doc", "Date", "Author", "Category", "Status", "Photo"],
      [
        "Oldest Published",
        "https://docs.google.com/document/d/1R3C0fWAvOWhCjfTFFYveuvFH6WMll3FZLazL8i_OI8E/edit",
        "2026-12-01",
        "Alex Rivera",
        "Pocket Cloud",
        "Published",
        "https://drive.google.com/thumbnail?id=1xUkI-gmsMAh26VkHbmmSKyr-ggNDRw6H&sz=w1280",
      ],
      [
        "Already Posted",
        "https://docs.google.com/document/d/1AvMp4Mgri4e_x60Po4pQmN5MuoJdXo21fTBDiwKScAk/edit",
        "2026-12-09",
        "Alex Rivera",
        "AI Architecture",
        "Published",
        "https://drive.google.com/thumbnail?id=13RmVMWzdHMd56y_VgMqTq42mLs2JdOPy&sz=w1280",
      ],
      [
        "Newest Unposted",
        "https://docs.google.com/document/d/11pEQvv8I_7-KB6aF6rgHNBf69OcjT01mG2h8mG0Tj_w/edit",
        "2026-12-10",
        "Alex Rivera",
        "Pocket Cloud",
        "Published",
        "https://drive.google.com/thumbnail?id=1XkgA-j-pgRoHDDqMoTxVHbFNorOxH6iB&sz=w1280",
      ],
    ];

    const mockVault = {
      async resolveSecret(svc) {
        if (svc === "blog-devto-api") return { username: "alex", password: "devto-key" };
        throw new Error("not found");
      },
    };

    let indexNowPayload = null;
    const mockFetch = async (url, opts = {}) => {
      if (url.includes(`/spreadsheets/${DEFAULT_BLOG_SHEET_ID}/values/Sheet1!A1:G200`)) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ values: allPublishedValues }) };
      }
      if (url.includes("api.indexnow.org")) {
        indexNowPayload = JSON.parse(opts.body);
        return { ok: true, status: 200 };
      }
      if (url.includes("/api/syndication/ping")) {
        return { ok: false, status: 503 };
      }
      return { ok: true, status: 200, text: async () => "{}", json: async () => ({ items: [] }) };
    };

    try {
      const dry = await backfillPosts({
        limit: 1,
        platforms: ["devto"],
        dryRun: true,
        token: "mock-token",
        vaultClient: mockVault,
        ledgerPath,
        configPath,
        fetchFn: mockFetch,
      });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.selectedCount, 1);
      assert.equal(dry.candidates[0].docId, "11pEQvv8I_7-KB6aF6rgHNBf69OcjT01mG2h8mG0Tj_w");

      // Also verify promotePosts passes indexNowKey into direct syndication fallback
      const promoted = await promotePosts({
        posts: [dry.candidates[0]],
        noSocial: true,
        noCrosspost: true,
        noWaymarkNotify: true,
        kitOut: tmpDir,
        token: "mock-token",
        configPath,
        fetchFn: mockFetch,
      });
      assert.equal(promoted.syndication.via, "direct");
      assert.equal(indexNowPayload.key, "key1234567890abcdef");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
