"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const appsProxy = require("../../agent/apps-proxy");

test("apps-proxy keeps normal HTTP pool unblocked with >64 concurrent SSE streams and cleans up on client disconnect", async () => {
  const activeSseRes = new Set();
  const closedEvents = [];

  const upstream = http.createServer((req, res) => {
    if (req.url === "/pocket-call/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      res.write("event: ready\ndata: {\"ok\":true}\n\n");
      activeSseRes.add(res);
      res.once("close", () => {
        activeSseRes.delete(res);
        closedEvents.push(Date.now());
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const appMeta = { name: "pocket-call", displayName: "Pocket Call", port: upPort };
  const upstreamMeta = { nodeId: "test-node", host: "127.0.0.1", port: upPort };

  const proxyServer = http.createServer((req, res) => {
    appsProxy.proxyHttpRequest(req, res, upstreamMeta, req.url, appMeta, "pocket-cloud.local", 8080);
  });
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  const proxyPort = proxyServer.address().port;

  const openSseRequests = [];
  try {
    // 1. Open 70 concurrent SSE connections (> proxyHttpAgent maxSockets=64)
    await Promise.all(
      Array.from({ length: 70 }, () =>
        new Promise((resolve, reject) => {
          const req = http.get(
            {
              hostname: "127.0.0.1",
              port: proxyPort,
              path: "/pocket-call/api/events",
              headers: { Accept: "text/event-stream" },
            },
            (res) => {
              let buf = "";
              res.on("data", (chunk) => {
                buf += chunk.toString("utf8");
                if (buf.includes("event: ready")) {
                  resolve();
                }
              });
              res.on("error", () => {});
            }
          );
          req.on("error", () => {});
          openSseRequests.push(req);
          setTimeout(() => reject(new Error("Timed out opening SSE stream")), 5000);
        })
      )
    );

    assert.equal(activeSseRes.size, 70);

    // 2. Normal HTTP request to the same upstream must still succeed immediately
    const healthRes = await Promise.race([
      fetch(`http://127.0.0.1:${proxyPort}/pocket-call/api/health`),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Normal HTTP request starved by SSE pool")), 1500)),
    ]);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.deepEqual(healthJson, { ok: true, path: "/pocket-call/api/health" });

    // 3. Destroying all client SSE requests must close upstream SSE responses promptly
    for (const req of openSseRequests) {
      try { req.destroy(); } catch {}
    }

    const deadline = Date.now() + 1500;
    while (activeSseRes.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(activeSseRes.size, 0, `Expected 0 active upstream SSE responses, still had ${activeSseRes.size}`);
  } finally {
    for (const req of openSseRequests) {
      try { req.destroy(); } catch {}
    }
    for (const res of activeSseRes) {
      try { res.destroy(); } catch {}
    }
    await new Promise((r) => proxyServer.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test("apps-proxy strips hop-by-hop response headers so sequential Connection: close POSTs never 400", async () => {
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, {
        "Content-Type": "application/json",
        Connection: "keep-alive",
        "Keep-Alive": "timeout=5",
      });
      res.end(JSON.stringify({ ok: true, len: Buffer.concat(chunks).length }));
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const appMeta = { name: "home-hub", displayName: "Home Hub", port: upPort };
  const upstreamMeta = { nodeId: "test-node", host: "127.0.0.1", port: upPort };

  const proxyServer = http.createServer((req, res) => {
    appsProxy.proxyHttpRequest(req, res, upstreamMeta, req.url, appMeta, "pocket-cloud.local", 8080);
  });
  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  const proxyPort = proxyServer.address().port;

  try {
    const payload = JSON.stringify({ domain: "light", service: "turn_off", data: { entity_id: "light.h6609" } });
    for (let i = 0; i < 6; i += 1) {
      const resp = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: proxyPort,
            path: "/home-hub/api/ha/service",
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(payload)),
              Connection: "close",
            },
          },
          (res) => {
            let body = "";
            res.on("data", (d) => {
              body += d.toString("utf8");
            });
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
          }
        );
        req.on("error", reject);
        req.write(payload);
        req.end();
      });
      assert.equal(resp.status, 200, `Request ${i} returned status ${resp.status}`);
      assert.equal(resp.headers["keep-alive"], undefined);
      const parsed = JSON.parse(resp.body);
      assert.equal(parsed.ok, true);
    }
  } finally {
    await new Promise((r) => proxyServer.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test("normalizeLocalUpstreamHost allows loopback/private/CGNAT and rejects public hosts", () => {
  assert.equal(appsProxy.normalizeLocalUpstreamHost("127.0.0.1"), "127.0.0.1");
  assert.equal(appsProxy.normalizeLocalUpstreamHost("localhost"), "localhost");
  assert.equal(appsProxy.normalizeLocalUpstreamHost("10.0.0.1"), "10.0.0.1");
  assert.equal(appsProxy.normalizeLocalUpstreamHost("172.16.0.5"), "172.16.0.5");
  assert.equal(appsProxy.normalizeLocalUpstreamHost("192.168.1.1"), "192.168.1.1");
  assert.equal(appsProxy.normalizeLocalUpstreamHost("169.254.1.2"), "169.254.1.2");
  assert.equal(appsProxy.normalizeLocalUpstreamHost("100.64.0.47"), "100.64.0.47");

  assert.equal(appsProxy.normalizeLocalUpstreamHost("8.8.8.8"), "");
  assert.equal(appsProxy.normalizeLocalUpstreamHost("example.com"), "");
  assert.equal(appsProxy.normalizeLocalUpstreamHost("172.32.0.1"), "");
  assert.equal(appsProxy.normalizeLocalUpstreamHost("100.128.0.1"), "");
  assert.equal(appsProxy.normalizeLocalUpstreamHost(""), "");
});

test("aggregateClusterApps & selectUpstream handle proxyViaAgent private apps properly", () => {
  const apps = appsProxy.aggregateClusterApps({
    haHostname: "pocket-cloud.local",
    agentPort: 8080,
    nodeEntries: [
      {
        nodeId: "relay-host",
        online: true,
        lanIp: "192.168.4.1",
        tailscaleIp: "100.64.0.47",
        port: 8080,
        apps: [
          {
            name: "private-app",
            displayName: "Private App",
            port: 1337,
            upstreamHost: "10.0.0.1",
            proxyViaAgent: true,
            authRequired: true,
            private: true,
            routePrefix: "/private-app",
            stripPrefix: true,
            group: "ai-voice",
            iconKind: "bridge",
            state: "run",
            enabled: true,
          },
        ],
      },
    ],
  });

  const priv = apps.find((a) => a.name === "private-app");
  assert.ok(priv);
  assert.equal(priv.authRequired, true);
  assert.equal(priv.private, true);
  assert.equal(priv.proxyViaAgent, true);
  assert.equal(priv.upstreamHost, "10.0.0.1");
  assert.equal(priv.group, "ai-voice");
  assert.equal(priv.iconKind, "bridge");
  assert.equal(priv.instances[0].agentPort, 8080);
  assert.equal(priv.instances[0].directUrl, null);
  assert.equal(priv.instances[0].tailscaleDirectUrl, null);

  // Remote node WITH Tailscale prefers tailscaleIp via agentPort
  const upTs = appsProxy.selectUpstream(priv, "entry-node", [], "192.168.80.1", true);
  assert.deepEqual(upTs, {
    nodeId: "relay-host",
    host: "100.64.0.47",
    port: 8080,
    viaAgent: true,
  });

  // Remote node WITHOUT Tailscale falls back to lanIp via agentPort
  const upLan = appsProxy.selectUpstream(priv, "entry-node", [], "192.168.1.254", false);
  assert.deepEqual(upLan, {
    nodeId: "relay-host",
    host: "192.168.4.1",
    port: 8080,
    viaAgent: true,
  });

  // Host node itself connects directly to upstreamHost:port without relay
  const upSelf = appsProxy.selectUpstream(priv, "relay-host", [], "192.168.4.1", true);
  assert.deepEqual(upSelf, {
    nodeId: "relay-host",
    host: "10.0.0.1",
    port: 1337,
    viaAgent: false,
  });
});

test("2-hop HTTP + SSE proxy via agent keeps unstripped relay path and strips auth at final hop", async () => {
  const seenUpstream = [];
  const seenRelay = [];

  const localUpstream = http.createServer((req, res) => {
    seenUpstream.push({ url: req.url, headers: req.headers });
    if (req.url === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.write("event: ready\ndata: {\"ok\":true}\n\n");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((r) => localUpstream.listen(0, "127.0.0.1", r));
  const localPort = localUpstream.address().port;

  const appMeta = {
    name: "private-app",
    displayName: "Private App",
    port: localPort,
    upstreamHost: "127.0.0.1",
    proxyViaAgent: true,
    authRequired: true,
    private: true,
    routePrefix: "/private-app",
    stripPrefix: true,
  };

  const relayAgent = http.createServer((req, res) => {
    seenRelay.push({ url: req.url, headers: req.headers });
    assert.equal(req.headers["x-cluster-token"], "secret-test-token");
    assert.equal(req.headers["x-pocket-cloud-relay-hop"], "1");
    assert.equal(req.headers.cookie, undefined);
    assert.ok(req.url.startsWith("/private-app/"), `Expected unstripped path, got ${req.url}`);
    const stripped = req.url.slice("/private-app".length) || "/";
    appsProxy.proxyHttpRequest(
      req,
      res,
      { nodeId: "relay-host", host: "127.0.0.1", port: localPort, viaAgent: false },
      stripped,
      appMeta,
      "pocket-cloud.local",
      8080
    );
  });
  await new Promise((r) => relayAgent.listen(0, "127.0.0.1", r));
  const relayPort = relayAgent.address().port;

  const entryProxy = http.createServer((req, res) => {
    const stripped = req.url.slice("/private-app".length) || "/";
    appsProxy.proxyHttpRequest(
      req,
      res,
      { nodeId: "relay-host", host: "127.0.0.1", port: relayPort, viaAgent: true },
      stripped,
      appMeta,
      "pocket-cloud.local",
      8080,
      { clusterToken: "secret-test-token", originalPath: req.url }
    );
  });
  await new Promise((r) => entryProxy.listen(0, "127.0.0.1", r));
  const entryPort = entryProxy.address().port;

  try {
    const apiRes = await fetch(`http://127.0.0.1:${entryPort}/private-app/api/ping?x=1`, {
      headers: {
        Cookie: "pc_session=user-cookie",
        Authorization: "Bearer user-bearer",
      },
    });
    assert.equal(apiRes.status, 200);
    assert.deepEqual(await apiRes.json(), { ok: true, path: "/api/ping?x=1" });

    assert.equal(seenRelay[0].url, "/private-app/api/ping?x=1");
    assert.equal(seenUpstream[0].url, "/api/ping?x=1");
    assert.equal(seenUpstream[0].headers["x-cluster-token"], undefined);
    assert.equal(seenUpstream[0].headers.authorization, undefined);
    assert.equal(seenUpstream[0].headers.cookie, undefined);
    assert.equal(seenUpstream[0].headers["x-pocket-cloud-relay-hop"], undefined);
    assert.equal(seenUpstream[0].headers["x-forwarded-prefix"], "/private-app");

    // Verify SSE streams across both hops
    const sseFrame = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: "127.0.0.1",
          port: entryPort,
          path: "/private-app/events",
          headers: { Accept: "text/event-stream", Cookie: "pc_session=abc" },
        },
        (res) => {
          let buf = "";
          res.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            if (buf.includes("event: ready")) {
              req.destroy();
              resolve(buf);
            }
          });
        }
      );
      req.on("error", () => {});
      setTimeout(() => reject(new Error("SSE timeout across 2-hop relay")), 3000);
    });
    assert.match(sseFrame, /event: ready/);
    assert.equal(seenUpstream[1].headers["x-cluster-token"], undefined);
    assert.equal(seenUpstream[1].headers.cookie, undefined);
  } finally {
    await new Promise((r) => entryProxy.close(r));
    await new Promise((r) => relayAgent.close(r));
    await new Promise((r) => localUpstream.close(r));
  }
});

test("sendAppAuthRequired returns 401 JSON for API and 401 HTML unlock page for browsers", async () => {
  const appMeta = { name: "private-app", displayName: "Private <App>" };
  const server = http.createServer((req, res) => {
    appsProxy.sendAppAuthRequired(res, req, appMeta, req.url);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    const apiRes = await fetch(`http://127.0.0.1:${port}/private-app/messages`, {
      headers: { Accept: "application/json" },
    });
    assert.equal(apiRes.status, 401);
    assert.match(apiRes.headers.get("content-type") || "", /application\/json/);
    assert.deepEqual(await apiRes.json(), {
      ok: false,
      error: "Authentication required for private app",
    });

    const htmlRes = await fetch(`http://127.0.0.1:${port}/private-app/?tab=1`, {
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
    assert.equal(htmlRes.status, 401);
    assert.match(htmlRes.headers.get("content-type") || "", /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /Private &lt;App&gt;/);
    assert.match(html, /\/#unlock-next=%2Fprivate-app%2F%3Ftab%3D1/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
