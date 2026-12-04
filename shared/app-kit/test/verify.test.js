"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const appKit = require("../index");

function requestRaw(port, reqPath, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on("error", reject);
    if (body != null) req.write(body);
    req.end();
  });
}

test("normalizeBasePath and stripBasePath handle root and prefixed routes cleanly", () => {
  assert.equal(appKit.normalizeBasePath(""), "");
  assert.equal(appKit.normalizeBasePath("/"), "");
  assert.equal(appKit.normalizeBasePath("home-hub/"), "/home-hub");
  assert.equal(appKit.stripBasePath("/home-hub", "/home-hub"), "/");
  assert.equal(appKit.stripBasePath("/home-hub/", "/home-hub"), "/");
  assert.equal(appKit.stripBasePath("/home-hub/api/health", "/home-hub"), "/api/health");
  assert.equal(appKit.stripBasePath("/api/health", ""), "/api/health");
});

test("createStaticHandler serves /shared-ui/*, static assets with ETag/304/gzip, security headers, and blocks traversal", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "app-kit-test-"));
  const pubDir = path.join(tmpDir, "public");
  fs.mkdirSync(pubDir, { recursive: true });
  const bigCss = "body { color: #eef3ff; }\n".repeat(120);
  fs.writeFileSync(path.join(pubDir, "index.html"), "<!doctype html><h1>OK</h1>", "utf8");
  fs.writeFileSync(path.join(pubDir, "styles.css"), bigCss, "utf8");
  fs.writeFileSync(path.join(tmpDir, "secret.txt"), "top-secret", "utf8");

  const handleStatic = appKit.createStaticHandler({
    publicDir: pubDir,
    appDir: tmpDir,
    basePath: "/demo",
  });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const rel = appKit.stripBasePath(u.pathname, "/demo");
    if (rel === "/api/echo" && req.method === "POST") {
      const data = await appKit.readJsonBody(req);
      return appKit.sendJson(res, 200, { ok: true, data }, { req, cors: true });
    }
    return handleStatic(u.pathname, req, res);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const sharedRes = await requestRaw(port, "/demo/shared-ui/tokens.css");
    assert.equal(sharedRes.status, 200);
    assert.equal(sharedRes.headers["x-content-type-options"], "nosniff");
    assert.match(sharedRes.body.toString("utf8"), /--pc-bg:\s*#050811/);

    const cssGz = await requestRaw(port, "/demo/styles.css", {
      headers: { "Accept-Encoding": "gzip" },
    });
    assert.equal(cssGz.status, 200);
    assert.equal(cssGz.headers["content-encoding"], "gzip");
    assert.equal(zlib.gunzipSync(cssGz.body).toString("utf8"), bigCss);

    const etag = cssGz.headers.etag;
    assert.ok(etag);
    const cached = await requestRaw(port, "/demo/styles.css", {
      headers: { "If-None-Match": etag },
    });
    assert.equal(cached.status, 304);

    const trav = await requestRaw(port, "/demo/..%2fsecret.txt");
    assert.equal(trav.status, 403);

    const post = await requestRaw(port, "/demo/api/echo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hello: "cluster" }),
    });
    assert.equal(post.status, 200);
    assert.equal(post.headers["access-control-allow-origin"], "*");
    assert.deepEqual(JSON.parse(post.body.toString("utf8")), {
      ok: true,
      data: { hello: "cluster" },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ensureSelfSignedCert uses cluster CA when present", () => {
  const tmpTls = fs.mkdtempSync(path.join(os.tmpdir(), "app-kit-tls-"));
  fs.writeFileSync(path.join(tmpTls, "server.crt"), "CERTDATA", "utf8");
  fs.writeFileSync(path.join(tmpTls, "server.key"), "KEYDATA", "utf8");
  try {
    const res = appKit.ensureSelfSignedCert({ clusterTlsDir: tmpTls });
    assert.equal(res.source, "cluster-ca");
    assert.equal(res.cert.toString("utf8"), "CERTDATA");
    assert.equal(res.key.toString("utf8"), "KEYDATA");
  } finally {
    fs.rmSync(tmpTls, { recursive: true, force: true });
  }
});

test("loadSiteConfig returns generic defaults under POCKET_CLOUD_SITE_CONFIG=none and merges local overlay file", () => {
  const prev = process.env.POCKET_CLOUD_SITE_CONFIG;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "app-kit-site-"));
  const cfgPath = path.join(tmpDir, "site-config.json");
  try {
    process.env.POCKET_CLOUD_SITE_CONFIG = "none";
    const generic = appKit.loadSiteConfig();
    assert.equal(generic.ownerName, "Owner");
    assert.equal(generic.nodes.server, "server-1");
    assert.equal(generic.endpoints.sunshineHostIp, "127.0.0.1");

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        ownerName: "TestLab",
        nodes: { server: "lab-server-1" },
        endpoints: { frigateUrl: "http://192.0.2.50:5000" },
      }),
      "utf8"
    );
    process.env.POCKET_CLOUD_SITE_CONFIG = cfgPath;
    const loaded = appKit.loadSiteConfig();
    assert.equal(loaded.ownerName, "TestLab");
    assert.equal(loaded.nodes.server, "lab-server-1");
    assert.equal(loaded.nodes.tvDownstairs, "media-box-1");
    assert.equal(loaded.endpoints.frigateUrl, "http://192.0.2.50:5000");
  } finally {
    if (prev === undefined) delete process.env.POCKET_CLOUD_SITE_CONFIG;
    else process.env.POCKET_CLOUD_SITE_CONFIG = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
