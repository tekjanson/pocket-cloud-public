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

test("createLocalAiClient handles health, embeddings, structured JSON extraction, and fail-open errors", async () => {
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/api/tags") {
      return appKit.sendJson(res, 200, { models: [{ name: "qwen2.5:3b" }, { name: "nomic-embed-text:latest" }] });
    }
    if (u.pathname === "/health") {
      return appKit.sendJson(res, 200, { status: "ok" });
    }
    if (u.pathname === "/v1/audio/voices") {
      return appKit.sendJson(res, 200, { voices: ["af_heart", "am_adam"] });
    }
    if (u.pathname === "/v1/audio/speech" && req.method === "POST") {
      const payload = await appKit.readJsonBody(req);
      res.writeHead(200, { "Content-Type": "audio/pcm" });
      res.write(Buffer.from([0x01, 0x02, 0x03, 0x04]));
      res.end(Buffer.from(String(payload.input || "").slice(0, 4)));
      return;
    }
    if (u.pathname === "/inference" && req.method === "POST") {
      return appKit.sendJson(res, 200, { text: "grip it and rip it" });
    }
    if (u.pathname === "/api/embeddings") {
      return appKit.sendJson(res, 200, { embedding: [0.25, 0.5, 0.75] });
    }
    if (u.pathname === "/api/chat") {
      return appKit.sendJson(res, 200, {
        message: { content: JSON.stringify({ commitments: ["lock front door"], category: "Commitment" }) },
        eval_count: 20,
        eval_duration: 250000000,
      });
    }
    return appKit.sendJson(res, 404, { error: "not found" });
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const client = appKit.createLocalAiClient({
      ollamaUrl: base,
      whisperUrl: `${base}/inference`,
      ttsUrl: base,
    });
    const h = await client.health();
    assert.equal(h.ok, true);
    assert.equal(h.ollama.ok, true);
    assert.deepEqual(h.ollama.models, ["qwen2.5:3b", "nomic-embed-text:latest"]);
    assert.equal(h.whisper.ok, true);
    assert.equal(h.tts.voices, 2);

    const emb = await client.embed("hello pocket cloud");
    assert.equal(emb.ok, true);
    assert.equal(emb.dims, 3);
    assert.deepEqual(emb.vector, [0.25, 0.5, 0.75]);

    const ext = await client.extractJson({ system: "JSON", prompt: "lock front door" });
    assert.equal(ext.ok, true);
    assert.deepEqual(ext.data, { commitments: ["lock front door"], category: "Commitment" });
    assert.equal(ext.tokPerSec, 80);

    const voices = await client.listVoices();
    assert.equal(voices.ok, true);
    assert.deepEqual(voices.voices, ["af_heart", "am_adam"]);

    const ttsStream = await client.synthesizeSpeechStream({ input: "hello", voice: "af_heart" });
    assert.equal(ttsStream.ok, true);
    const ttsChunks = [];
    for await (const c of ttsStream.stream) ttsChunks.push(c);
    assert.equal(Buffer.concat(ttsChunks).subarray(0, 4).equals(Buffer.from([0x01, 0x02, 0x03, 0x04])), true);

    const stt = await client.transcribeAudio(Buffer.from("RIFF0000WAVEfmt "));
    assert.equal(stt.ok, true);
    assert.equal(stt.text, "grip it and rip it");

    // Fail-open on unreachable port
    const deadClient = appKit.createLocalAiClient({
      ollamaUrl: "http://127.0.0.1:1",
      whisperUrl: "http://127.0.0.1:1/inference",
      ttsUrl: "http://127.0.0.1:1",
    });
    const deadEmb = await deadClient.embed("test", { timeoutMs: 500 });
    assert.equal(deadEmb.ok, false);
    assert.equal(deadEmb.vector, null);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("createHudClient pushes via HTTP, mirrors retained channel via MQTT, and falls back to MQTT", async () => {
  const httpCalls = [];
  const mqttCalls = [];
  let failHttp = false;

  const mockFetch = async (url, opts = {}) => {
    httpCalls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    if (failHttp) {
      throw new Error("connect ECONNREFUSED");
    }
    if (url.endsWith("/api/hud/channels")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, channels: [{ id: "pocket-call" }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, active: true }) };
  };

  const mockBus = {
    publish(topic, payload, opts) {
      mqttCalls.push({ topic, payload, opts });
      return { ok: true, topic };
    },
  };

  const client = appKit.createHudClient({
    evenCasterUrl: "http://127.0.0.1:4100/even-caster/",
    clusterAgentUrl: "http://127.0.0.1:8080",
    bus: mockBus,
    source: "test-app",
    fetchFn: mockFetch,
  });

  const dashRes = await client.pushDashboard({
    channel: "Pocket Call",
    title: "Polly · Call HUD",
    lines: ["[RUN] Build universal HUD"],
  });
  assert.equal(dashRes.ok, true);
  assert.equal(dashRes.transport, "http");
  assert.equal(httpCalls.length, 1);
  assert.equal(httpCalls[0].url, "http://127.0.0.1:4100/even-caster/api/hud/push");
  assert.equal(httpCalls[0].body.kind, "dashboard");
  assert.equal(httpCalls[0].body.channel, "pocket-call");
  assert.equal(httpCalls[0].body.replace, true);
  assert.equal(mqttCalls.length, 1);
  assert.equal(mqttCalls[0].topic, appKit.HUD_MQTT_TOPICS.channelsPrefix + "/pocket-call");
  assert.equal(mqttCalls[0].opts.retain, true);
  assert.equal(mqttCalls[0].payload.pushId, dashRes.pushId);

  const channelsRes = await client.getChannels();
  assert.equal(channelsRes.ok, true);
  assert.equal(channelsRes.data.channels[0].id, "pocket-call");

  failHttp = true;
  const toastRes = await client.pushToast({ title: "Worker Ready", body: "Finished cleanly" });
  assert.equal(toastRes.ok, true);
  assert.equal(toastRes.transport, "mqtt");
  assert.equal(mqttCalls[1].topic, appKit.HUD_MQTT_TOPICS.toast.replace("/toast", "/push"));
  assert.equal(mqttCalls[1].payload.kind, "toast");

  const clearRes = await client.clear({ transport: "mqtt" });
  assert.equal(clearRes.ok, true);
  assert.equal(clearRes.transport, "mqtt");
  assert.equal(mqttCalls[2].payload.kind, "clear");
  assert.equal(mqttCalls[2].payload.force, true);
});

test("serveStaticFile supports video/mp4 MIME, Accept-Ranges, HTTP 206 Range, 416, and HEAD", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-kit-range-"));
  const mp4Bytes = Buffer.from("0123456789ABCDEF0123456789abcdef");
  fs.writeFileSync(path.join(dir, "clip.mp4"), mp4Bytes);
  const handle = appKit.createStaticHandler({ publicDir: dir, basePath: "" });
  const server = http.createServer((req, res) => handle(req.url, req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const full = await requestRaw(port, "/clip.mp4");
    assert.equal(full.status, 200);
    assert.equal(full.headers["content-type"], "video/mp4");
    assert.equal(full.headers["accept-ranges"], "bytes");
    assert.deepEqual(full.body, mp4Bytes);

    const part = await requestRaw(port, "/clip.mp4", { headers: { Range: "bytes=4-11" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers["content-range"], `bytes 4-11/${mp4Bytes.length}`);
    assert.equal(part.headers["content-length"], "8");
    assert.equal(part.body.toString(), "456789AB");

    const suffix = await requestRaw(port, "/clip.mp4", { headers: { Range: "bytes=-6" } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.body.toString(), "abcdef");

    const head = await requestRaw(port, "/clip.mp4", { method: "HEAD", headers: { Range: "bytes=0-3" } });
    assert.equal(head.status, 206);
    assert.equal(head.headers["content-length"], "4");
    assert.equal(head.body.length, 0);

    const bad = await requestRaw(port, "/clip.mp4", { headers: { Range: "bytes=999-1000" } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers["content-range"], `bytes */${mp4Bytes.length}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
