"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const kg = require("..");
const wcs = kg.standards.waymarkContextSync;

function makeTempDir(prefix = "pc-wcs-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFixtureStore(dir) {
  const store = new kg.KnowledgeGraphStore({ filePath: path.join(dir, "kg.json") });
  store.state.syncedAt = "2026-12-28T12:00:00.000Z";
  store.state.meta = { gitBranch: "main", gitHead: "abc1234" };

  store.upsertNode({
    id: "host:node-1",
    type: "host",
    label: "node-1",
    namespace: "infra",
    privacyScope: "lan",
    attrs: { kind: "android", roles: ["worker", "web"], online: true, lanIp: "192.0.2.38" },
  });
  store.upsertNode({
    id: "singleton:mosquitto",
    type: "singleton",
    label: "mosquitto",
    namespace: "infra",
    privacyScope: "lan",
    attrs: { activeHost: "node-1", port: 1883, description: "MQTT broker" },
  });
  store.upsertNode({
    id: "app:waymark",
    type: "app",
    label: "Waymark",
    namespace: "infra",
    privacyScope: "lan",
    attrs: { version: "1.0.22", port: 3000, primaryHost: "node-1" },
  });
  store.upsertNode({
    id: "app:home-hub",
    type: "app",
    label: "Home Hub",
    namespace: "home",
    privacyScope: "lan",
    attrs: { version: "1.3.36", port: 3100, primaryHost: "node-1" },
  });
  store.upsertNode({
    id: "shared_lib:app-kit",
    type: "shared_lib",
    label: "app-kit",
    namespace: "infra",
    privacyScope: "lan",
    attrs: {},
  });
  store.upsertEdge({ from: "app:home-hub", to: "shared_lib:app-kit", type: "USES_LIB", namespace: "infra" });

  // Sensitive nodes that must NEVER appear in compiled bundle
  store.upsertNode({
    id: "waymark_sheet:my_password_manager",
    type: "waymark_sheet",
    label: "My Password Manager",
    namespace: "personal",
    privacyScope: "vault",
    attrs: { sheetId: "secret-sheet-1" },
  });
  store.upsertNode({
    id: "waymark_sheet:pocket_cloud_vault",
    type: "waymark_sheet",
    label: "Pocket Cloud Vault",
    namespace: "personal",
    privacyScope: "private",
    attrs: { sheetId: "secret-sheet-2" },
  });
  store.upsertNode({
    id: "waymark_sheet:waymark_ledger_contact_foo",
    type: "waymark_sheet",
    label: ".waymark-ledger-contact:alice@example.com",
    namespace: "personal",
    privacyScope: "private",
    attrs: { sheetId: "secret-sheet-3" },
  });
  store.upsertNode({
    id: "person:alice",
    type: "person",
    label: "Alice Example",
    namespace: "personal",
    privacyScope: "private",
    attrs: { email: "alice@example.com" },
  });
  store.upsertNode({
    id: "memory:safe_eng",
    type: "memory",
    label: "Adopted Waymark linker hub",
    namespace: "personal",
    privacyScope: "private",
    attrs: { category: "Pocket Call (decision)", content: "Use Waymark linker for AI Context Hub", updated: "2026-12-28" },
  });
  store.upsertNode({
    id: "memory:leaky_token",
    type: "memory",
    label: "Debug note",
    namespace: "personal",
    privacyScope: "private",
    attrs: {
      category: "Pocket Call (fact)",
      content: "Saw oauth token " + ["ya", "29."].join("") + "abcdefghijklmnopqrstuvwxyz123456 in logs",
      updated: "2026-12-28",
    },
  });
  store.upsertNode({
    id: "room:office",
    type: "room",
    label: "Office",
    namespace: "home",
    privacyScope: "lan",
    attrs: {},
  });
  store.upsertNode({
    id: "room:nursery",
    type: "room",
    label: "MJ Nursery",
    namespace: "home",
    privacyScope: "private",
    attrs: {},
  });
  return store;
}

function makeFakeCodeStore() {
  return {
    getStats: () => ({
      exists: true,
      fileCount: 42,
      symbolCount: 300,
      bridgeCount: 18,
      bridgeCountsByKind: { "route-bridge": 12, "mqtt-bridge": 6 },
      gitHead: "abc1234",
    }),
    listFiles: () => [
      { filePath: "apps/home-hub/server.js", ownerNodeId: "app:home-hub", lang: "js", symbolCount: 25, bridgeCount: 10 },
      { filePath: "shared/app-kit/index.js", ownerNodeId: "shared_lib:app-kit", lang: "js", symbolCount: 12, bridgeCount: 4 },
    ],
    listBridges: () => [
      { bridgeKind: "route-bridge", fromOwner: "app:home-hub", toOwner: "repo:agent", contractKey: "/home-hub/api/overview" },
      { bridgeKind: "mqtt-bridge", fromOwner: "app:home-hub", toOwner: "singleton:mosquitto", contractKey: "pocketcloud/v1/home/#" },
    ],
  };
}

function makeFakeCatalog() {
  return {
    apps: {
      waymark: { displayName: "Waymark", description: "Turn Google Sheets into interactive tools", version: "1.0.22", port: 3000, defaultRole: "web", sharedLibs: [] },
      "home-hub": { displayName: "Home Hub", description: "Smart home overlay", version: "1.3.36", port: 3100, defaultRole: "web", sharedLibs: ["app-kit", "ui-kit"] },
    },
  };
}

function makeMockGoogleApi() {
  let seq = 1;
  const files = new Map();
  const sheetsData = new Map();
  const requests = [];

  const fetchFn = async (urlStr, opts = {}) => {
    const method = (opts.method || "GET").toUpperCase();
    requests.push({ method, url: urlStr });
    const jsonRes = (data, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(data),
      json: async () => data,
    });

    if (urlStr.startsWith("https://oauth2.googleapis.com/token")) {
      return jsonRes({ access_token: "mock-access-token", expires_in: 3600 });
    }
    if (urlStr.startsWith("https://www.googleapis.com/drive/v3/files?") && method === "GET") {
      const u = new URL(urlStr);
      const q = u.searchParams.get("q") || "";
      const nameMatch = q.match(/name='([^']+)'/);
      const mimeMatch = q.match(/mimeType='([^']+)'/);
      const parentMatch = q.match(/'([^']+)' in parents/);
      const found = [];
      for (const f of files.values()) {
        if (f.trashed) continue;
        if (nameMatch && f.name !== nameMatch[1]) continue;
        if (mimeMatch && f.mimeType !== mimeMatch[1]) continue;
        if (parentMatch && !(f.parents || []).includes(parentMatch[1])) continue;
        found.push({ id: f.id, name: f.name, webViewLink: f.webViewLink });
      }
      return jsonRes({ files: found });
    }
    if (urlStr.startsWith("https://www.googleapis.com/drive/v3/files/") && method === "GET") {
      const idPart = decodeURIComponent(urlStr.split("/files/")[1].split("?")[0]);
      const f = files.get(idPart);
      if (!f) return jsonRes({ error: "not found" }, 404);
      return jsonRes(f);
    }
    if (urlStr.startsWith("https://www.googleapis.com/drive/v3/files") && method === "POST") {
      const meta = JSON.parse(opts.body);
      const id = `mock_id_${String(seq++).padStart(20, "0")}`;
      const f = {
        id,
        name: meta.name,
        mimeType: meta.mimeType,
        parents: meta.parents || [],
        trashed: false,
        webViewLink: `https://example.test/file/${id}`,
      };
      files.set(id, f);
      return jsonRes(f);
    }
    if (urlStr.startsWith("https://www.googleapis.com/upload/drive/v3/files?") && method === "POST") {
      const rawBody = String(opts.body || "");
      const metaMatch = rawBody.match(/\r\n\r\n(\{[^\r\n]+\})\r\n--/);
      const meta = metaMatch ? JSON.parse(metaMatch[1]) : { name: "doc", mimeType: "application/vnd.google-apps.document" };
      const id = `mock_doc_${String(seq++).padStart(19, "0")}`;
      const f = {
        id,
        name: meta.name,
        mimeType: meta.mimeType,
        parents: meta.parents || [],
        trashed: false,
        webViewLink: `https://docs.google.com/document/d/${id}/edit`,
        html: rawBody,
        patchCount: 0,
      };
      files.set(id, f);
      return jsonRes(f);
    }
    if (urlStr.startsWith("https://www.googleapis.com/upload/drive/v3/files/") && method === "PATCH") {
      const idPart = decodeURIComponent(urlStr.split("/files/")[1].split("?")[0]);
      const f = files.get(idPart);
      if (!f) return jsonRes({ error: "not found" }, 404);
      f.html = String(opts.body || "");
      f.patchCount = (f.patchCount || 0) + 1;
      return jsonRes({ id: f.id, name: f.name, webViewLink: f.webViewLink });
    }
    if (urlStr.startsWith("https://sheets.googleapis.com/v4/spreadsheets/")) {
      const after = urlStr.split("/spreadsheets/")[1];
      const sheetId = decodeURIComponent(after.split("/")[0]);
      if (after.includes(":clear") && method === "POST") {
        sheetsData.set(sheetId, []);
        return jsonRes({ clearedRange: "Sheet1!A1:ZZ" });
      }
      if (after.includes(":append") && method === "POST") {
        const body = JSON.parse(opts.body);
        const existing = sheetsData.get(sheetId) || [];
        sheetsData.set(sheetId, [...existing, ...(body.values || [])]);
        return jsonRes({ updates: { updatedRows: (body.values || []).length } });
      }
      if (method === "PUT") {
        const body = JSON.parse(opts.body);
        sheetsData.set(sheetId, body.values || []);
        return jsonRes({ updatedRows: (body.values || []).length });
      }
      if (method === "GET") {
        return jsonRes({ values: sheetsData.get(sheetId) || [] });
      }
    }
    return jsonRes({ error: `Unhandled ${method} ${urlStr}` }, 500);
  };

  return { fetchFn, files, sheetsData, requests };
}

test("compiler is deterministic, bounded, and includes sibling repos without raw code", () => {
  const dir = makeTempDir();
  try {
    const store = makeFixtureStore(dir);
    const opts = {
      store,
      codeStore: makeFakeCodeStore(),
      catalog: makeFakeCatalog(),
      repoDir: dir,
      siblingRepos: [
        { name: "Waymark", branch: "main", head: "a1b2c3d", version: "1.0.0", description: "Waymark sheets app", topDirs: ["server", "public"], recentCommits: ["a1b2c3d Fix detection"] },
      ],
    };
    const b1 = wcs.compileContextBundle(opts);
    const b2 = wcs.compileContextBundle(opts);

    assert.equal(b1.docs.length, 6);
    assert.deepEqual(
      b1.docs.map((d) => d.sha256),
      b2.docs.map((d) => d.sha256)
    );
    assert.equal(b1.sheets.hub.sha256, b2.sheets.hub.sha256);
    assert.equal(b1.sheets.index.sha256, b2.sheets.index.sha256);
    for (const doc of b1.docs) {
      assert.ok(doc.bytes < wcs.MAX_DOC_BYTES, `${doc.title} should be under 30 KB`);
      assert.ok(!doc.html.includes("function "), "must not dump raw source code");
    }
    for (const row of b1.sheets.index.rows) {
      assert.ok(row[2].length <= wcs.MAX_CELL_CHARS, "index Content cell bounded");
    }
    const doc00 = b1.docs.find((d) => d.key === "doc00");
    assert.ok(doc00, "doc00 README should be compiled");
    assert.equal(doc00.title, "00 — README: Gemini Self-Configuration Guide");
    assert.ok(doc00.markdown.includes("Pocket Cloud Brainstormer"));
    for (const def of wcs.DOC_DEFS) {
      assert.ok(doc00.markdown.includes(def.title), `doc00 should reference ${def.title}`);
    }
    for (const sheetDef of Object.values(wcs.SHEET_DEFS)) {
      assert.ok(doc00.markdown.includes(sheetDef.title), `doc00 should reference ${sheetDef.title}`);
    }
    for (const col of wcs.INBOX_HEADERS) {
      assert.ok(doc00.markdown.includes(col), `doc00 should document Inbox column ${col}`);
    }
    assert.ok(/privacy|never ask for|never link/i.test(doc00.markdown));
    const doc00Audit = wcs.sanitizeAndAuditBundle(b1);
    assert.equal(doc00Audit.ok, true);

    const doc02 = b1.docs.find((d) => d.key === "doc02");
    assert.ok(doc02.markdown.includes("Waymark"));
    assert.ok(doc02.markdown.includes("/home-hub/api/overview"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("privacy & secret redaction gate strips vault/contacts/PII and redacts synthetic secrets", () => {
  const dir = makeTempDir();
  try {
    const store = makeFixtureStore(dir);
    const bundle = wcs.compileContextBundle({
      store,
      codeStore: makeFakeCodeStore(),
      catalog: makeFakeCatalog(),
      repoDir: dir,
      siblingRepos: [],
    });
    const combinedBefore = bundle.docs.map((d) => d.html).join("\n") + JSON.stringify(bundle.sheets);
    assert.ok(!/my password manager/i.test(combinedBefore));
    assert.ok(!/pocket cloud vault/i.test(combinedBefore));
    assert.ok(!/\.waymark-ledger-contact/i.test(combinedBefore));
    assert.ok(!/alice@example\.com/i.test(combinedBefore));
    assert.ok(!/MJ Nursery/i.test(combinedBefore));
    assert.ok(!combinedBefore.includes(wcs.PRIMARY_LINKER_SHEET_ID));

    // Inject synthetic secret tokens and confirm sanitizeAndAuditBundle redacts them cleanly
    const fakeKey = ["AI", "za"].join("") + "SyFakeTestKey0123456789abcdef";
    const fakeGh = ["gh", "p_"].join("") + "0123456789abcdef0123456789abcdef";
    bundle.docs[0].html += `\n<p>${fakeKey} ${fakeGh}</p>`;
    const audit = wcs.sanitizeAndAuditBundle(bundle);
    assert.equal(audit.ok, true);
    assert.ok(audit.redactions >= 2);
    assert.ok(!bundle.docs[0].html.includes(fakeKey));
    assert.ok(!bundle.docs[0].html.includes(fakeGh));
    assert.ok(bundle.docs[0].html.includes("[REDACTED_SECRET]"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("publishContextBundle creates once, skips unchanged, patches in place, and protects Brainstorm Inbox", async () => {
  const dir = makeTempDir();
  try {
    const store = makeFixtureStore(dir);
    const tokenPath = path.join(dir, "waymark-oauth-token.json");
    const statePath = path.join(dir, "gemini-context-sync.json");
    fs.writeFileSync(
      tokenPath,
      JSON.stringify({
        access_token: "initial-token",
        refresh_token: "rt",
        client_id: "cid",
        client_secret: "csec",
        expiry_date: Date.now() + 3600 * 1000,
      })
    );
    const mock = makeMockGoogleApi();
    const compile = (knownIds = {}) =>
      wcs.compileContextBundle({
        store,
        codeStore: makeFakeCodeStore(),
        catalog: makeFakeCatalog(),
        repoDir: dir,
        siblingRepos: [],
        knownIds,
      });

    // Run 1: creates folder, 3 sheets, 5 docs
    const r1 = await wcs.publishContextBundle({
      bundle: compile(),
      recompileWithIds: compile,
      oauthTokenPath: tokenPath,
      statePath,
      fetchFn: mock.fetchFn,
    });
    assert.equal(r1.ok, true);
    assert.ok(r1.folderId);
    assert.equal(Object.keys(r1.sheets).length, 3);
    assert.equal(Object.keys(r1.docs).length, 6);
    assert.ok(r1.writes >= 11);

    // Hub linker rows should reference resolved sheet IDs and never link Google Docs in the Link column
    const hubData = mock.sheetsData.get(r1.sheets.hub.sheetId);
    const hubFlat = JSON.stringify(hubData);
    assert.ok(hubFlat.includes(`#/sheet/${r1.sheets.index.sheetId}`));
    assert.ok(hubFlat.includes(`#/sheet/${r1.sheets.inbox.sheetId}`));
    assert.ok(hubFlat.includes("00 — README: Gemini Self-Configuration Guide"));
    assert.ok(!hubData.some((row) => String(row[2] || "").startsWith("https://docs.google.com/document")));

    // Add a user brainstorm row to Brainstorm Inbox
    const inboxId = r1.sheets.inbox.sheetId;
    const inboxBefore = mock.sheetsData.get(inboxId);
    mock.sheetsData.set(inboxId, [
      ...inboxBefore,
      ["User idea from Gemini", "Test preservation", "Backlog", "Waymark", "Polly", "High", "", "test", "", "Gemini Brainstorm"],
    ]);

    // Run 2: unchanged inputs -> 0 writes!
    const writeCountBefore = mock.requests.filter((r) => ["POST", "PUT", "PATCH"].includes(r.method)).length;
    const prevState = wcs.loadSyncState(statePath);
    const r2 = await wcs.publishContextBundle({
      bundle: compile({
        folderId: prevState.folderId,
        sheets: Object.fromEntries(Object.entries(prevState.sheets).map(([k, v]) => [k, v.sheetId])),
        docs: Object.fromEntries(Object.entries(prevState.docs).map(([k, v]) => [k, v.fileId])),
      }),
      recompileWithIds: compile,
      oauthTokenPath: tokenPath,
      statePath,
      fetchFn: mock.fetchFn,
    });
    const writeCountAfter = mock.requests.filter((r) => ["POST", "PUT", "PATCH"].includes(r.method)).length;
    assert.equal(r2.writes, 0);
    assert.equal(writeCountAfter, writeCountBefore);
    assert.equal(mock.sheetsData.get(inboxId).length, inboxBefore.length + 1);

    // Run 3: modify KG -> in-place PATCH preserves exact fileId, Brainstorm Inbox untouched
    const originalDoc01Id = r1.docs.doc01.fileId;
    store.upsertNode({
      id: "host:node-2",
      type: "host",
      label: "node-2",
      namespace: "infra",
      privacyScope: "lan",
      attrs: { kind: "android", roles: ["worker"], online: true, lanIp: "192.0.2.47" },
    });
    const r3 = await wcs.publishContextBundle({
      bundle: compile({
        folderId: prevState.folderId,
        sheets: Object.fromEntries(Object.entries(prevState.sheets).map(([k, v]) => [k, v.sheetId])),
        docs: Object.fromEntries(Object.entries(prevState.docs).map(([k, v]) => [k, v.fileId])),
      }),
      recompileWithIds: compile,
      oauthTokenPath: tokenPath,
      statePath,
      fetchFn: mock.fetchFn,
    });
    assert.equal(r3.docs.doc01.fileId, originalDoc01Id);
    assert.ok(r3.writes >= 1);
    assert.equal(mock.files.get(originalDoc01Id).patchCount, 1);
    assert.ok(mock.sheetsData.get(inboxId).some((row) => row[0] === "User idea from Gemini"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("anti-echo filter skips generated Context Docs in drive-catalog while keeping Brainstorm Inbox", async () => {
  const dir = makeTempDir();
  try {
    const statePath = path.join(dir, "gemini-context-sync.json");
    wcs.saveSyncState(
      {
        folderId: "folder-123",
        folderName: wcs.DEFAULT_FOLDER_NAME,
        docs: {
          doc00: { fileId: "ctx-doc-000", title: wcs.DOC_DEFS[0].title },
          doc01: { fileId: "ctx-doc-001", title: wcs.DOC_DEFS[1].title },
        },
        sheets: {
          inbox: { sheetId: "inbox-sheet-001", title: wcs.SHEET_DEFS.inbox.title },
        },
      },
      statePath
    );

    const driveDbPath = path.join(dir, "drive-index.db");
    const db = new DatabaseSync(driveDbPath);
    db.exec(`
      CREATE TABLE files (
        account TEXT, file_id TEXT, name TEXT, mime_type TEXT, folder_path TEXT,
        modified_time TEXT, owned_by_me INTEGER, web_view_link TEXT, trashed INTEGER, ignore_reason TEXT
      );
      CREATE TABLE file_understanding (
        account TEXT, file_id TEXT, doc_kind TEXT, summary TEXT, tags_json TEXT,
        privacy_scope TEXT, waymark_template TEXT, waymark_action TEXT
      );
    `);
    const ins = db.prepare("INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)");
    ins.run("test@example.com", "ctx-doc-000", wcs.DOC_DEFS[0].title, "application/vnd.google-apps.document", wcs.DEFAULT_FOLDER_NAME, "2026-12-28T00:00:00Z", 1, "https://docs.google.com/document/d/ctx-doc-000");
    ins.run("test@example.com", "ctx-doc-001", wcs.DOC_DEFS[1].title, "application/vnd.google-apps.document", wcs.DEFAULT_FOLDER_NAME, "2026-12-28T00:00:00Z", 1, "https://docs.google.com/document/d/ctx-doc-001");
    ins.run("test@example.com", "ctx-doc-002", wcs.DOC_DEFS[2].title, "application/vnd.google-apps.document", wcs.DEFAULT_FOLDER_NAME, "2026-12-28T00:00:00Z", 1, "https://docs.google.com/document/d/ctx-doc-002");
    ins.run("test@example.com", "normal-doc-003", "Project Notes", "application/vnd.google-apps.document", "Notes", "2026-12-28T00:00:00Z", 1, "https://docs.google.com/document/d/normal-doc-003");
    ins.run("test@example.com", "inbox-sheet-001", wcs.SHEET_DEFS.inbox.title, "application/vnd.google-apps.spreadsheet", wcs.DEFAULT_FOLDER_NAME, "2026-12-28T00:00:00Z", 1, "https://docs.google.com/spreadsheets/d/inbox-sheet-001");
    db.close();

    const store = new kg.KnowledgeGraphStore({ filePath: path.join(dir, "kg.json") });
    await kg.standards.collectorRegistry.runCollectors(store, {
      only: ["drive-catalog"],
      driveIndexDbPath: driveDbPath,
      contextSyncStatePath: statePath,
    });
    const labels = Object.values(store.state.nodes).map((n) => n.label);
    assert.ok(!labels.includes(wcs.DOC_DEFS[0].title));
    assert.ok(!labels.includes(wcs.DOC_DEFS[1].title));
    assert.ok(!labels.includes(wcs.DOC_DEFS[2].title));
    assert.ok(labels.includes("Project Notes"));
    assert.ok(labels.includes(wcs.SHEET_DEFS.inbox.title));

    // Also verify sync.js highSignalRe matches Brainstorm Inbox
    const syncSrc = fs.readFileSync(path.join(__dirname, "..", "sync.js"), "utf8");
    assert.ok(syncSrc.includes("brainstorm inbox"));
    assert.ok(syncSrc.includes("ai context"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
