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
