"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const zlib = require("zlib");

const { createAgyCore, extractAttentionSnippet } = require("../../agent/agy-core");
const appsProxy = require("../../agent/apps-proxy");
const appKit = require("../../shared/app-kit");
const { orderUpdateTargets } = require("../lib/updater");

test("agyCore listSessions summary cache and extractAttentionSnippet stay fast on large sessions", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-perf-agy-"));
  try {
    const longMd = "### Heading\n" + ("```js\nconst x = 1;\n```\nSome **markdown** prose with [links](https://example.com).\n").repeat(350) + "Ready for review?";
    const sessions = [];
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 50; i += 1) {
      sessions.push({
        id: `agy-${i}`,
        title: `Session ${i}`,
        workspace: tmpDir,
        workspaceName: "ws",
        model: "gemini-3.8-flash-high",
        mode: "auto",
        lastSeenAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        messages: [
          { id: "u1", role: "user", text: "Help", createdAt: nowIso },
          { id: "a1", role: "assistant", status: "done", text: longMd, tools: [], createdAt: nowIso, finishedAt: nowIso },
        ],
      });
    }
    fs.writeFileSync(path.join(tmpDir, "agy-sessions.json"), JSON.stringify(sessions));

    const core = createAgyCore({ clusterDir: tmpDir, homeDir: tmpDir, nodeId: "test-node" });

    assert.equal(extractAttentionSnippet(longMd, null, []), "Ready for review?");

    // Warm cache once
    const first = core.listSessions();
    assert.equal(first.length, 50);
    assert.equal(first[0].attentionSnippet, "Ready for review?");

    const t0 = performance.now();
    for (let r = 0; r < 20; r += 1) {
      const list = core.listSessions();
      assert.equal(list.length, 50);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 100, `Expected 20x50 cached listSessions calls <100ms, got ${elapsedMs.toFixed(2)}ms`);

    // Cache invalidates when session is flagged
    const ackRes = core.ackSession("agy-0", { flagged: true });
    assert.equal(ackRes.ok, true);
    assert.equal(ackRes.session.flagged, true);
    assert.equal(core.listSessions().find((s) => s.id === "agy-0").flagged, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("appsProxy caches loadLocalApps and skips redundant cluster-apps.json writes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-perf-proxy-"));
  try {
    appsProxy.saveLocalApps(tmpDir, {
      "home-hub": { name: "home-hub", displayName: "Home Hub", port: 3100, routePrefix: "/home-hub", basePath: "/home-hub", stripPrefix: false },
    });
    const a1 = appsProxy.loadLocalApps(tmpDir);
    const a2 = appsProxy.loadLocalApps(tmpDir);
    assert.strictEqual(a1, a2);

    const nodeEntries = [
      {
        nodeId: "node-1",
        online: true,
        lanIp: "192.0.2.10",
        apps: [{ name: "home-hub", displayName: "Home Hub", port: 3100, routePrefix: "/home-hub", basePath: "/home-hub", stripPrefix: false, state: "run" }],
      },
    ];
    appsProxy.aggregateClusterApps({ nodeEntries, clusterDir: tmpDir });
    const clusterAppsPath = path.join(tmpDir, "cluster-apps.json");
    const st1 = fs.statSync(clusterAppsPath);
    await new Promise((r) => setTimeout(r, 20));
    appsProxy.aggregateClusterApps({ nodeEntries, clusterDir: tmpDir });
    const st2 = fs.statSync(clusterAppsPath);
    assert.equal(st1.mtimeMs, st2.mtimeMs);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("appKit serves gzipped JSON, cached static ETag 304, and plain JSON when gzip not requested", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-perf-kit-"));
  const pubDir = path.join(tmpDir, "public");
  fs.mkdirSync(pubDir, { recursive: true });
  fs.writeFileSync(path.join(pubDir, "index.html"), "<!doctype html><html><body>" + "x".repeat(1600) + "</body></html>\n");
  const bigPayload = { ok: true, sensors: Array.from({ length: 100 }, (_, i) => ({ id: `s_${i}`, state: "ok" })) };
  const server = http.createServer((req, res) => {
    const p = (req.url || "/").split("?")[0];
    if (p === "/api/overview") return appKit.sendJson(res, 200, bigPayload, { req });
    return appKit.serveStaticFile(pubDir, p === "/demo/" ? "index.html" : p, res, { req });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    // 1. Gzip JSON when Accept-Encoding: gzip is sent
    const gzResp = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/api/overview", headers: { "Accept-Encoding": "gzip" } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
      }).on("error", reject);
    });
    assert.equal(gzResp.status, 200);
    assert.equal(gzResp.headers["content-encoding"], "gzip");
    const decoded = JSON.parse(zlib.gunzipSync(gzResp.buf).toString("utf8"));
    assert.equal(decoded.sensors.length, 100);

    // 2. Uncompressed JSON when Accept-Encoding omitted
    const rawResp = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/api/overview" }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
      }).on("error", reject);
    });
    assert.equal(rawResp.status, 200);
    assert.equal(rawResp.headers["content-encoding"], undefined);
    assert.ok(rawResp.buf.length > gzResp.buf.length);

    // 3. Static asset ETag -> 304 Not Modified
    const idxResp = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/demo/", headers: { "Accept-Encoding": "gzip" } }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
      }).on("error", reject);
    });
    assert.equal(idxResp.status, 200);
    assert.ok(idxResp.headers.etag);

    const notModResp = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/demo/", headers: { "If-None-Match": idxResp.headers.etag } }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode }));
      }).on("error", reject);
    });
    assert.equal(notModResp.status, 304);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("agyCore auto-resume recovers recent interrupted sessions, re-queues jobs, and prevents crash loops", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-perf-resume-"));
  try {
    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 60 * 1000).toISOString();
    const oldIso = new Date(nowMs - 45 * 60 * 1000).toISOString();

    const seedSessions = [
      {
        id: "sess-recent-conv",
        title: "Recent Conv",
        conversationId: "conv-123",
        workspace: tmpDir,
        model: "gemini-3.8-flash-high",
        mode: "auto",
        createdAt: recentIso,
        updatedAt: recentIso,
        messages: [
          { id: "u1", role: "user", text: "Optimize cluster" },
          { id: "a1", role: "assistant", status: "streaming", text: "Working", createdAt: recentIso },
        ],
      },
      {
        id: "sess-recent-new",
        title: "Recent New",
        conversationId: null,
        workspace: tmpDir,
        model: "gemini-3.8-flash-high",
        mode: "plan",
        createdAt: recentIso,
        updatedAt: recentIso,
        messages: [
          { id: "u2", role: "user", text: "Initial task before init" },
          { id: "a2", role: "assistant", status: "streaming", text: "", createdAt: recentIso },
        ],
      },
      {
        id: "sess-stale-old",
        title: "Old Interrupted",
        conversationId: "conv-old",
        workspace: tmpDir,
        model: "gemini-3.8-flash-high",
        mode: "auto",
        createdAt: oldIso,
        updatedAt: oldIso,
        messages: [
          { id: "u3", role: "user", text: "Old task" },
          { id: "a3", role: "assistant", status: "streaming", text: "", createdAt: oldIso },
        ],
      },
      {
        id: "sess-crash-loop",
        title: "Crash Loop",
        conversationId: "conv-loop",
        workspace: tmpDir,
        model: "gemini-3.8-flash-high",
        mode: "auto",
        createdAt: recentIso,
        updatedAt: recentIso,
        autoResumeAttempts: [recentIso, recentIso],
        messages: [
          { id: "u4", role: "user", text: "Keep crashing" },
          { id: "a4", role: "assistant", status: "streaming", text: "", createdAt: recentIso },
        ],
      },
    ];
    fs.writeFileSync(path.join(tmpDir, "agy-sessions.json"), JSON.stringify(seedSessions));

    const seedQueue = [
      { id: "aq-1", title: "Running job", prompt: "Do work", status: "running", autoResumeCount: 0 },
      { id: "aq-2", title: "Looped job", prompt: "Do work", status: "running", autoResumeCount: 2 },
    ];
    fs.writeFileSync(path.join(tmpDir, "agy-queue.json"), JSON.stringify(seedQueue));

    const core = createAgyCore({ clusterDir: tmpDir, homeDir: tmpDir, nodeId: "test-node" });

    // Interrupted queue job 1 was re-queued, job 2 hit max attempts and failed
    const q = core.listQueue();
    assert.equal(q.find((j) => j.id === "aq-1").status, "queued");
    assert.equal(q.find((j) => j.id === "aq-1").autoResumeCount, 1);
    assert.equal(q.find((j) => j.id === "aq-2").status, "error");

    const launched = [];
    const res = core.resumeInterruptedSessions({
      launcher: (opts) => {
        launched.push(opts);
        return { runId: `run-${launched.length}`, sessionId: opts.sessionId };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.resumed.length, 2);
    assert.equal(launched.length, 2);
    assert.equal(launched[0].sessionId, "sess-recent-conv");
    assert.match(launched[0].prompt, /Auto-resumed after Pocket Cloud agent restart/);
    assert.equal(launched[1].sessionId, "sess-recent-new");
    assert.match(launched[1].prompt, /Initial task before init/);
    assert.ok(res.skipped.some((x) => x.sessionId === "sess-crash-loop" && x.reason === "crash_loop_limit"));
    assert.ok(!launched.some((x) => x.sessionId === "sess-stale-old"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("orderUpdateTargets puts local host last while preserving remote order", () => {
  const ordered = orderUpdateTargets(
    [
      { id: "node-android-1", transport: "ssh" },
      { id: "workstation-1", transport: "local" },
      { id: "server-1", transport: "ssh" },
      { id: "media-box-1", transport: "ssh" },
    ],
    "workstation-1"
  );
  assert.deepEqual(
    ordered.map((n) => n.id),
    ["node-android-1", "server-1", "media-box-1", "workstation-1"]
  );
});

test("appsProxy.proxyHttpRequest forwards GET requests cleanly without premature socket destroy", async () => {
  const payload = { ok: true, msg: "hello-proxy", items: Array.from({ length: 50 }, (_, i) => i) };
  const upstream = http.createServer((req, res) => {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    if (String(req.headers["accept-encoding"] || "").includes("gzip")) {
      const gz = zlib.gzipSync(raw, { level: 3 });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip", "Content-Length": String(gz.length) });
      res.end(gz);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(raw.length) });
    res.end(raw);
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const appMeta = { name: "home-hub", displayName: "Home Hub", port: upPort };
  const proxy = http.createServer((req, res) => {
    appsProxy.proxyHttpRequest(req, res, { nodeId: "upstream-1", host: "127.0.0.1", port: upPort }, req.url, appMeta, "pocket-cloud.local", 8080);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const pxPort = proxy.address().port;

  try {
    const resp = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: pxPort, path: "/home-hub/api/overview", headers: { "Accept-Encoding": "gzip" } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
      }).on("error", reject);
    });
    assert.equal(resp.status, 200);
    assert.equal(resp.headers["content-encoding"], "gzip");
    assert.equal(resp.headers["x-pocket-cloud-upstream"], "upstream-1");
    const decoded = JSON.parse(zlib.gunzipSync(resp.buf).toString("utf8"));
    assert.deepEqual(decoded, payload);
  } finally {
    proxy.close();
    upstream.close();
  }
});
