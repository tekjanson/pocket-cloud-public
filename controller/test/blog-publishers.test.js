"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");

const {
  HASHNODE_GQL_URL,
  docJsonToMarkdown,
  inferDevtoTags,
  buildBlueskyPost,
  publishToDevto,
  verifyHashnodeCredentials,
  publishToHashnode,
  publishToBluesky,
  crossPostArticles,
} = require("../lib/blog-publishers");
const { createBlogOnboardServer } = require("../lib/blog-onboard");

function makeMockVault() {
  const store = new Map();
  return {
    store,
    async resolveSecret(query) {
      if (!store.has(query)) throw Object.assign(new Error("Not found"), { statusCode: 404 });
      return store.get(query);
    },
    async setSecretEntry(entry) {
      store.set(entry.serviceId, {
        site: entry.site,
        serviceId: entry.serviceId,
        username: entry.username,
        password: entry.password,
        url: entry.url,
        category: entry.category,
        notes: entry.notes,
      });
      return { created: true, serviceId: entry.serviceId };
    },
  };
}

describe("blog-publishers docJsonToMarkdown & Bluesky formatting", () => {
  it("converts Google Docs JSON into clean Markdown with permanent Drive images, captions, and canonical footer", () => {
    const mockDoc = {
      title: "Human in Production",
      inlineObjects: {
        "kix.img1": {
          inlineObjectProperties: {
            embeddedObject: {
              imageProperties: {
                contentUri: "https://docs.google.com/docs-images-rt/ephemeral-signed-url",
                sourceUri: "https://drive.google.com/uc?export=download&id=13RmVMWzdHMd56y_VgMqTq42mLs2JdOPy",
              },
            },
          },
        },
      },
      body: {
        content: [
          {
            paragraph: {
              paragraphStyle: { namedStyleType: "HEADING_1" },
              elements: [{ textRun: { content: "Human in Production\n" } }],
            },
          },
          {
            paragraph: {
              paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
              elements: [
                { textRun: { content: "We replaced staging queues with " } },
                { textRun: { content: "Copy, Never Cut", textStyle: { bold: true } } },
                { textRun: { content: " and " } },
                { textRun: { content: "DERIVED_FROM", textStyle: { weightedFontFamily: { fontFamily: "Roboto Mono" } } } },
                { textRun: { content: " links.\n" } },
              ],
            },
          },
          {
            paragraph: {
              paragraphStyle: { namedStyleType: "NORMAL_TEXT", alignment: "CENTER" },
              elements: [{ inlineObjectElement: { inlineObjectId: "kix.img1" } }],
            },
          },
          {
            paragraph: {
              paragraphStyle: { namedStyleType: "NORMAL_TEXT", alignment: "CENTER" },
              elements: [{ textRun: { content: "Immutable vault hero diagram.\n", textStyle: { italic: true } } }],
            },
          },
          {
            paragraph: {
              paragraphStyle: { namedStyleType: "HEADING_2" },
              elements: [{ textRun: { content: "Why It Works\n" } }],
            },
          },
          {
            paragraph: {
              bullet: { listId: "kix.list1" },
              elements: [
                { textRun: { content: "Read " } },
                { textRun: { content: "Configure Your Slop", textStyle: { link: { url: "https://example.com/waymark/public/1/post/x" } } } },
                { textRun: { content: "\n" } },
              ],
            },
          },
        ],
      },
    };

    const md = docJsonToMarkdown(mockDoc, {
      canonicalUrl: "https://example.com/waymark/public/10E2JZM/post/abc123",
      rssUrl: "https://example.com/waymark/public/10E2JZM/rss.xml",
    });

    assert.equal(md.includes("# Human in Production"), false);
    assert.ok(md.includes("We replaced staging queues with **Copy, Never Cut** and `DERIVED_FROM` links."));
    assert.ok(md.includes("![Immutable vault hero diagram.](https://drive.google.com/thumbnail?id=13RmVMWzdHMd56y_VgMqTq42mLs2JdOPy&sz=w1600)"));
    assert.ok(md.includes("*Immutable vault hero diagram.*"));
    assert.ok(md.includes("## Why It Works"));
    assert.ok(md.includes("- Read [Configure Your Slop](https://example.com/waymark/public/1/post/x)"));
    assert.ok(md.includes("Originally published on the [Waymark Blog](https://example.com/waymark/public/10E2JZM/post/abc123)"));
  });

  it("builds Bluesky post under 290 graphemes with accurate UTF-8 hashtag facet offsets", () => {
    const res = buildBlueskyPost(
      { title: "Calling My Cluster — Café Edition", category: "Pocket Cloud" },
      "Voice calls to my home cluster turned spare moments into live code and 3D prints."
    );
    assert.ok([...res.text].length <= 290);
    assert.ok(res.facets.length >= 2);
    const buf = Buffer.from(res.text, "utf8");
    for (const f of res.facets) {
      const slice = buf.subarray(f.index.byteStart, f.index.byteEnd).toString("utf8");
      assert.equal(slice, `#${f.features[0].tag}`);
    }
  });

  it("selects game-dev & knowledge-graph tags for Dev.to and Bluesky", () => {
    const gamePost = {
      title: "Building a Knowledge-Graph-Driven Roguelite: Blink the End",
      category: "Game Dev & Knowledge Graph",
    };
    const devtoTags = inferDevtoTags(gamePost);
    assert.ok(devtoTags.includes("gamedev"));
    assert.ok(devtoTags.includes("knowledgegraph"));
    assert.ok(devtoTags.length <= 4);

    const bsky = buildBlueskyPost(gamePost, "A 22-node loop graph drives every run.");
    assert.ok(bsky.text.includes("#GameDev"));
    assert.ok(bsky.text.includes("#IndieGame"));
    assert.ok(bsky.facets.length === 3);
    const buf = Buffer.from(bsky.text, "utf8");
    for (const f of bsky.facets) {
      assert.equal(buf.subarray(f.index.byteStart, f.index.byteEnd).toString("utf8"), `#${f.features[0].tag}`);
    }
  });
});

describe("blog-publishers Tier 1 API calls & ledger idempotency", () => {
  it("publishes to Dev.to, Hashnode, and Bluesky, then skips duplicates on re-run", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-pub-test-"));
    const ledgerPath = path.join(tmpDir, "ledger.json");
    const vault = makeMockVault();
    await vault.setSecretEntry({
      site: "Bluesky",
      serviceId: "blog-bluesky-api",
      username: "swiftirons.bsky.social",
      password: "app-password-123",
    });
    await vault.setSecretEntry({
      site: "Dev.to",
      serviceId: "blog-devto-api",
      username: "alex",
      password: "devto-key-123",
    });
    await vault.setSecretEntry({
      site: "Hashnode",
      serviceId: "blog-hashnode-api",
      username: "alex",
      password: "hn-pat-123",
    });

    const hits = { devto: 0, hashnodeMe: 0, hashnodePub: 0, bskySess: 0, bskyBlob: 0, bskyPost: 0 };
    const mockFetch = async (url, opts = {}) => {
      if (url === "https://dev.to/api/articles") {
        hits.devto += 1;
        const body = JSON.parse(opts.body);
        assert.equal(body.article.canonical_url, "https://example.com/waymark/public/1/post/doc123456789012345678");
        return { ok: true, status: 201, json: async () => ({ id: 99, url: "https://dev.to/alex/post-99" }) };
      }
      if (url === HASHNODE_GQL_URL) {
        assert.equal(HASHNODE_GQL_URL, "https://gql-beta.hashnode.com/");
        assert.equal(opts.headers.Authorization, "Bearer hn-pat-123");
        const body = JSON.parse(opts.body);
        if (body.query.includes("publications(")) {
          hits.hashnodeMe += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: { me: { username: "alex", publications: { edges: [{ node: { id: "pub123", title: "Pocket Cloud", url: "https://hn.dev" } }] } } },
            }),
          };
        }
        hits.hashnodePub += 1;
        assert.equal(body.variables.input.publicationId, "pub123");
        assert.equal(body.variables.input.coverImage, post.photo);
        assert.equal(body.variables.input.coverImageOptions, undefined);
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: { publishPost: { post: { id: "hn1", url: "https://hn.dev/post-1" } } } }),
        };
      }
      if (url.endsWith("createSession")) {
        hits.bskySess += 1;
        return { ok: true, status: 200, json: async () => ({ did: "did:plc:123", handle: "swiftirons.bsky.social", accessJwt: "jwt1" }) };
      }
      if (url.includes("drive.google.com/thumbnail")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "image/jpeg" },
          arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer,
        };
      }
      if (url.endsWith("uploadBlob")) {
        hits.bskyBlob += 1;
        return { ok: true, status: 200, json: async () => ({ blob: { $type: "blob", ref: { $link: "cid1" } } }) };
      }
      if (url.endsWith("createRecord")) {
        hits.bskyPost += 1;
        return { ok: true, status: 200, json: async () => ({ uri: "at://did:plc:123/app.bsky.feed.post/rkey99" }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const post = {
      docId: "doc123456789012345678",
      title: "Human in Production: AI Architecture",
      category: "AI Architecture",
      photo: "https://drive.google.com/thumbnail?id=13RmVMWzdHMd56y_VgMqTq42mLs2JdOPy&sz=w1280",
      canonicalUrl: "https://example.com/waymark/public/1/post/doc123456789012345678",
    };

    try {
      const first = await crossPostArticles([post], {
        vaultClient: vault,
        fetchFn: mockFetch,
        ledgerPath,
        markdownByDocId: { [post.docId]: "## Intro\n\nBody text\n" },
        excerpts: new Map([[post.docId, "Immutable originals plus production repair."]]),
      });
      assert.equal(first.posted.length, 3);
      assert.equal(first.errors.length, 0);
      const bskyPosted = first.posted.find((e) => e.platform === "bluesky");
      assert.equal(bskyPosted.atUri, "at://did:plc:123/app.bsky.feed.post/rkey99");
      assert.equal(hits.devto, 1);
      assert.equal(hits.hashnodeMe, 1);
      assert.equal(hits.hashnodePub, 1);
      assert.equal(hits.bskyBlob, 1);
      assert.equal(hits.bskyPost, 1);

      const second = await crossPostArticles([post], {
        vaultClient: vault,
        fetchFn: mockFetch,
        ledgerPath,
        markdownByDocId: { [post.docId]: "## Intro\n\nBody text\n" },
      });
      assert.equal(second.posted.length, 0);
      assert.equal(second.skipped.length, 3);
      assert.equal(hits.devto, 1);
      assert.equal(hits.bskyPost, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("skips oversized >950KB Bluesky cover images gracefully and halts batch on HTTP 429", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-pub-429-"));
    const ledgerPath = path.join(tmpDir, "ledger.json");
    const vault = makeMockVault();
    await vault.setSecretEntry({
      site: "Bluesky",
      serviceId: "blog-bluesky-api",
      username: "swiftirons.bsky.social",
      password: "app-password-123",
    });
    await vault.setSecretEntry({
      site: "Dev.to",
      serviceId: "blog-devto-api",
      username: "alex",
      password: "devto-key-123",
    });

    let bskyBlobUploads = 0;
    let devtoCalls = 0;
    const mockFetch = async (url) => {
      if (url.endsWith("createSession")) {
        return { ok: true, status: 200, json: async () => ({ did: "did:plc:123", handle: "swiftirons.bsky.social", accessJwt: "jwt1" }) };
      }
      if (url.includes("huge-photo")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "image/png" },
          arrayBuffer: async () => new Uint8Array(960_000).buffer,
        };
      }
      if (url.endsWith("uploadBlob")) {
        bskyBlobUploads += 1;
        return { ok: true, status: 200, json: async () => ({ blob: {} }) };
      }
      if (url.endsWith("createRecord")) {
        return { ok: true, status: 200, json: async () => ({ uri: "at://did:plc:123/app.bsky.feed.post/rkeyBig" }) };
      }
      if (url === "https://dev.to/api/articles") {
        devtoCalls += 1;
        return {
          ok: false,
          status: 429,
          headers: { get: () => "60" },
          json: async () => ({ error: "rate limit" }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    try {
      const res = await crossPostArticles(
        [
          { docId: "docA123456789012345678", title: "Post A", photo: "https://example.com/huge-photo.png", canonicalUrl: "https://example.com/waymark/public/1/post/docA123456789012345678" },
          { docId: "docB123456789012345678", title: "Post B", photo: "https://example.com/huge-photo.png", canonicalUrl: "https://example.com/waymark/public/1/post/docB123456789012345678" },
        ],
        {
          vaultClient: vault,
          fetchFn: mockFetch,
          ledgerPath,
          platforms: ["bluesky", "devto"],
          markdownByDocId: {
            docA123456789012345678: "Body A",
            docB123456789012345678: "Body B",
          },
        }
      );
      assert.equal(bskyBlobUploads, 0);
      assert.equal(res.posted.filter((p) => p.platform === "bluesky").length, 2);
      // Dev.to hit 429 on Post A and stopped without retrying Post B
      assert.equal(devtoCalls, 1);
      assert.equal(res.errors.length, 1);
      assert.equal(res.errors[0].rateLimited, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("blog-publishers Hashnode GraphQL endpoint & error handling", () => {
  it("reports explicit non-JSON redirect error when Hashnode returns an HTML announcement page", async () => {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      redirected: true,
      url: "https://hashnode.com/changelog/2026-05-13-graphql-api-paid-access",
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : "") },
      text: async () => "<!DOCTYPE html><html><head><title>GraphQL API is moving to a paid offering | Hashnode</title></head><body>Moved</body></html>",
    });

    await assert.rejects(
      () => verifyHashnodeCredentials({ token: "hn-pat-123", fetchFn: mockFetch }),
      (err) => {
        assert.equal(err.nonJson, true);
        assert.equal(err.statusCode, 200);
        assert.equal(err.finalUrl, "https://hashnode.com/changelog/2026-05-13-graphql-api-paid-access");
        assert.match(err.message, /non-JSON response/);
        assert.match(err.message, /HTTP 200/);
        assert.match(err.message, /text\/html/);
        assert.match(err.message, /redirected to https:\/\/hashnode\.com\/changelog\/2026-05-13-graphql-api-paid-access/);
        assert.match(err.message, /GraphQL API is moving to a paid offering \| Hashnode/);
        return true;
      }
    );
  });

  it("reports explicit redirect error on unfollowed 301 response", async () => {
    const mockFetch = async () => ({
      ok: false,
      status: 301,
      headers: { get: (k) => (k.toLowerCase() === "location" ? "https://hashnode.com/announcements/graphql-api" : "") },
    });

    await assert.rejects(
      () => verifyHashnodeCredentials({ token: "hn-pat-123", fetchFn: mockFetch }),
      (err) => {
        assert.equal(err.statusCode, 301);
        assert.match(err.message, /endpoint redirected \(HTTP 301 -> https:\/\/hashnode\.com\/announcements\/graphql-api\)/);
        return true;
      }
    );
  });

  it("surfaces GraphQL error message and code from verifyHashnodeCredentials", async () => {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? "application/json; charset=utf-8" : "") },
      text: async () => JSON.stringify({
        errors: [{ message: "You must be logged in", extensions: { code: "UNAUTHENTICATED" } }],
        data: { me: null },
      }),
    });

    await assert.rejects(
      () => verifyHashnodeCredentials({ token: "bad-pat", fetchFn: mockFetch }),
      (err) => {
        assert.equal(err.code, "UNAUTHENTICATED");
        assert.equal(err.message, "Hashnode auth failed: You must be logged in (UNAUTHENTICATED)");
        return true;
      }
    );
  });

  it("reports non-JSON HTML errors and Pro-plan FORBIDDEN errors from publishToHashnode", async () => {
    const post = {
      docId: "doc123",
      title: "Test Post",
      category: "AI",
      canonicalUrl: "https://example.com/post/1",
    };

    const htmlFetch = async () => ({
      ok: true,
      status: 200,
      redirected: true,
      url: "https://hashnode.com/changelog/2026-05-13-graphql-api-paid-access",
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? "text/html; charset=utf-8" : "") },
      text: async () => "<html><head><title>GraphQL API moved</title></head></html>",
    });

    await assert.rejects(
      () => publishToHashnode(post, { markdown: "Body", token: "hn-pat", publicationId: "pub1", fetchFn: htmlFetch }),
      (err) => {
        assert.equal(err.nonJson, true);
        assert.match(err.message, /Hashnode publish failed: non-JSON response/);
        assert.match(err.message, /GraphQL API moved/);
        return true;
      }
    );

    const proFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? "application/json" : "") },
      text: async () => JSON.stringify({
        errors: [{
          message: "Publication does not have an active Pro plan. Upgrade in your dashboard to access this via the API.",
          extensions: { code: "FORBIDDEN" },
        }],
        data: null,
      }),
    });

    await assert.rejects(
      () => publishToHashnode(post, { markdown: "Body", token: "hn-pat", publicationId: "pub1", fetchFn: proFetch }),
      (err) => {
        assert.equal(err.code, "FORBIDDEN");
        assert.equal(err.proRequired, true);
        assert.match(err.message, /Hashnode publish failed: Publication does not have an active Pro plan/);
        assert.match(err.message, /\(FORBIDDEN\)/);
        return true;
      }
    );
  });
});

describe("blog-onboard handoff server", () => {
  it("enforces session token auth, verifies + saves Tier 1 keys to Vault, handles IndexNow setup, and triggers crosspost", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-ob-test-"));
    const ledgerPath = path.join(tmpDir, "ledger.json");
    const configPath = path.join(tmpDir, "blog-config.json");
    const spCfgPath = path.join(tmpDir, "site-pulse-config.json");
    const vault = makeMockVault();

    const mockFetch = async (url) => {
      if (url === "https://dev.to/api/users/me") {
        return { ok: true, status: 200, json: async () => ({ username: "swiftirons", name: "Alex" }) };
      }
      if (url.endsWith(".txt")) {
        const key = url.split("/").pop().replace(/\.txt$/, "");
        return { ok: true, status: 200, text: async () => key };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    let crossPostTriggered = 0;
    const srv = createBlogOnboardServer({
      email: "blog@example.com",
      vaultClient: vault,
      fetchFn: mockFetch,
      ledgerPath,
      configPath,
      sitePulseConfigPath: spCfgPath,
      promoteFn: async () => {
        crossPostTriggered += 1;
        return { crossPost: { posted: [{ platform: "devto", title: "Post 1", remoteUrl: "https://dev.to/swiftirons/p1" }], skipped: [], errors: [] } };
      },
    });

    const info = await srv.start(0);
    try {
      const base = `http://127.0.0.1:${info.port}`;
      const unauth = await fetch(`${base}/api/state`);
      assert.equal(unauth.status, 401);

      const stRes = await fetch(`${base}/api/state`, { headers: { "X-Onboard-Token": info.sessionToken } });
      assert.equal(stRes.status, 200);
      const stJson = await stRes.json();
      assert.equal(stJson.email, "blog@example.com");
      assert.equal(vault.store.has("blog-devto-account"), true);
      assert.ok(stJson.vaultUrl.includes("/waymark/#/sheet/"));

      const inRes = await fetch(`${base}/api/indexnow/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Onboard-Token": info.sessionToken },
        body: JSON.stringify({ key: "abcdef1234567890abcdef1234567890" }),
      });
      assert.equal(inRes.status, 200);
      const inJson = await inRes.json();
      assert.equal(inJson.verified, true);
      assert.equal(inJson.state.indexNow.verified, true);

      const connRes = await fetch(`${base}/api/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Onboard-Token": info.sessionToken },
        body: JSON.stringify({ platform: "devto", token: "secret-devto-key" }),
      });
      assert.equal(connRes.status, 200);
      const connJson = await connRes.json();
      assert.equal(connJson.ok, true);
      assert.equal(connJson.verified.username, "swiftirons");
      assert.equal(vault.store.get("blog-devto-api").password, "secret-devto-key");

      const cpRes = await fetch(`${base}/api/crosspost-latest`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Onboard-Token": info.sessionToken },
        body: JSON.stringify({ latest: 2 }),
      });
      assert.equal(cpRes.status, 200);
      assert.equal(crossPostTriggered, 1);
    } finally {
      await srv.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
