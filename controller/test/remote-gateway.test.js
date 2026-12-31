"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const { createRemoteAuth } = require("../../agent/remote-auth");
const { createRemoteGateway, sanitizeNextPath } = require("../../agent/remote-gateway");

async function startMockUpstream() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      xClusterToken: req.headers["x-cluster-token"] || null,
      authorization: req.headers.authorization || null,
      cookie: req.headers.cookie || null,
    });
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": "pc_session=leaked-lan-cookie; HttpOnly; Path=/",
      "Cache-Control": "public, max-age=3600",
    });
    res.end(JSON.stringify({ ok: true, upstream: true, path: req.url, tokenSeen: req.headers["x-cluster-token"] || null }));
  });
  srv.on("upgrade", (req, socket) => {
    seen.push({
      upgrade: true,
      url: req.url,
      xClusterToken: req.headers["x-cluster-token"] || null,
    });
    const acceptKey = crypto
      .createHash("sha1")
      .update(`${req.headers["sec-websocket-key"] || ""}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
    );
    socket.end();
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    port: srv.address().port,
    seen,
    stop: () => new Promise((resolve) => srv.close(() => resolve())),
  };
}

function sendRawUpgrade(port, pathStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      const hasCustomHost = Object.keys(headers).some((k) => k.toLowerCase() === "host");
      const hdrLines = [
        `GET ${pathStr} HTTP/1.1`,
        ...(hasCustomHost ? [] : [`Host: 127.0.0.1:${port}`]),
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}`,
      ];
      for (const [k, v] of Object.entries(headers)) hdrLines.push(`${k}: ${v}`);
      hdrLines.push("", "");
      sock.write(hdrLines.join("\r\n"));
    });
    let raw = "";
    sock.on("data", (d) => {
      raw += d.toString("utf8");
      if (raw.includes("\r\n\r\n")) {
        sock.destroy();
        resolve(raw.split("\r\n")[0]);
      }
    });
    sock.on("close", () => resolve(raw.split("\r\n")[0] || ""));
    sock.on("error", reject);
  });
}

test("remote-gateway enforces fail-closed default-deny, TOTP replay defense, __Host- cookies, CSRF, WS auth & revoke-all", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-remote-gw-test-"));
  const upstream = await startMockUpstream();
  const gw = createRemoteGateway({
    port: 0,
    upstreamPort: upstream.port,
    clusterDir: tmpDir,
    clusterToken: "local-secret-cluster-token-123",
  });
  const addr = await gw.start();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // sanitizeNextPath blocks open redirects
    assert.equal(sanitizeNextPath("//evil.com"), "/");
    assert.equal(sanitizeNextPath("/\\evil.com"), "/");
    assert.equal(sanitizeNextPath("/home-hub/?x=1"), "/home-hub/?x=1");

    // 1. Unconfigured gateway fails closed on everything except health & login shell
    const h = await fetch(`${base}/_remote/health`);
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { ok: true });

    const loginLocked = await fetch(`${base}/_remote/login`).then((r) => r.text());
    assert.ok(loginLocked.includes("set-passphrase"));

    const unconfLogin = await fetch(`${base}/_remote/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "long-enough-test-passphrase-123" }),
    });
    assert.equal(unconfLogin.status, 503);

    const apiBlocked = await fetch(`${base}/api/status`);
    assert.equal(apiBlocked.status, 401);

    const htmlRedirect = await fetch(`${base}/home-hub/`, {
      headers: { Accept: "text/html" },
      redirect: "manual",
    });
    assert.equal(htmlRedirect.status, 302);
    assert.ok(htmlRedirect.headers.get("location").startsWith("/_remote/login?next="));

    const wsUnauth = await sendRawUpgrade(addr.port, "/home-hub/ws");
    assert.ok(wsUnauth.includes("401"));
    assert.equal(upstream.seen.length, 0);

    // 2. Short passphrase rejected
    await assert.rejects(() => gw.auth.setPassphrase("short-pass"), /at least 16/);

    // 3. Configure strong passphrase + TOTP
    await gw.auth.setPassphrase("correct-horse-battery-staple-99");
    const totpSecret = gw.auth.generateTotpSecret();
    gw.auth.enableTotp(totpSecret);

    // Missing TOTP fails
    const badLogin = await fetch(`${base}/_remote/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
      body: JSON.stringify({ passphrase: "correct-horse-battery-staple-99" }),
    });
    assert.equal(badLogin.status, 401);

    // Valid passphrase + valid TOTP behind HTTPS proxy issues __Host-pc_remote without Domain=
    const curStep = Math.floor(Date.now() / 1000 / 30);
    const validTotp = gw.auth.computeTotpAtStep(totpSecret, curStep);
    const goodLogin = await fetch(`${base}/_remote/api/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Proto": "https",
        Host: "home.pocket-cloud.dev",
        "CF-Connecting-IP": "198.51.100.11",
      },
      body: JSON.stringify({
        passphrase: "correct-horse-battery-staple-99",
        totp: validTotp,
        next: "//evil.com",
      }),
    });
    assert.equal(goodLogin.status, 200);
    const goodJson = await goodLogin.json();
    assert.equal(goodJson.redirect, "/");
    const setCookie = goodLogin.headers.get("set-cookie") || "";
    assert.ok(setCookie.startsWith("__Host-pc_remote="), `Expected __Host-pc_remote, got ${setCookie}`);
    assert.ok(setCookie.includes("HttpOnly"));
    assert.ok(setCookie.includes("Secure"));
    assert.ok(setCookie.includes("SameSite=Lax"));
    assert.ok(setCookie.includes("Path=/"));
    assert.ok(!/domain=/i.test(setCookie), "Host-only cookie must NEVER set Domain=");

    // TOTP replay in the same time step is rejected
    const replayLogin = await fetch(`${base}/_remote/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.12" },
      body: JSON.stringify({
        passphrase: "correct-horse-battery-staple-99",
        totp: validTotp,
      }),
    });
    assert.equal(replayLogin.status, 401);

    // 4. Authenticated request proxies cleanly, strips pc_session/spoofed client tokens, forces private no-store
    const cookiePair = setCookie.split(";")[0];
    const proxied = await fetch(`${base}/api/status?foo=1`, {
      headers: {
        Cookie: `${cookiePair}; pc_session=client-forged-lan-cookie`,
        "X-Forwarded-Proto": "https",
        Host: "home.pocket-cloud.dev",
        "X-Cluster-Token": "attacker-spoofed-token",
      },
    });
    assert.equal(proxied.status, 200);
    assert.equal(proxied.headers.get("set-cookie"), null, "Upstream pc_session cookie must be stripped");
    assert.equal(proxied.headers.get("cache-control"), "private, no-store");
    assert.equal(proxied.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");
    const proxiedData = await proxied.json();
    assert.equal(proxiedData.upstream, true);
    assert.equal(proxiedData.tokenSeen, "local-secret-cluster-token-123");
    assert.equal(upstream.seen[0].cookie, null);

    // Host-header pinning rejects mismatched *.pocket-cloud.dev host on both HTTP & WebSocket when handle is configured
    gw.auth.setHandle("home");
    const wrongHostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path: "/_remote/health",
          method: "GET",
          headers: { Host: "other-user.pocket-cloud.dev", "X-Forwarded-Proto": "https" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(wrongHostStatus, 421);
    const wrongWs = await sendRawUpgrade(addr.port, "/home-hub/ws", {
      Cookie: cookiePair,
      Host: "other-user.pocket-cloud.dev",
      "X-Forwarded-Proto": "https",
    });
    assert.ok(wrongWs.includes("421"), `Expected 421 Misdirected Request on WS, got ${wrongWs}`);

    // Cross-site mutation blocked (CSRF)
    const csrfPost = await fetch(`${base}/_remote/api/revoke-all`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        "X-Forwarded-Proto": "https",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    assert.equal(csrfPost.status, 403);

    // Authenticated WebSocket upgrade succeeds & injects real local token
    const wsOk = await sendRawUpgrade(addr.port, "/home-hub/ws", {
      Cookie: cookiePair,
      "X-Forwarded-Proto": "https",
      Host: "home.pocket-cloud.dev",
      "X-Cluster-Token": "spoofed",
    });
    assert.ok(wsOk.includes("101"), `Expected 101 Switching Protocols, got ${wsOk}`);
    assert.equal(upstream.seen[1].upgrade, true);
    assert.equal(upstream.seen[1].xClusterToken, "local-secret-cluster-token-123");

    // 5. revoke-all immediately invalidates existing cookie
    const revRes = await fetch(`${base}/_remote/api/revoke-all`, {
      method: "POST",
      headers: { Cookie: cookiePair, "X-Forwarded-Proto": "https", Host: "home.pocket-cloud.dev" },
    });
    assert.equal(revRes.status, 200);
    const afterRevoke = await fetch(`${base}/api/status`, {
      headers: { Cookie: cookiePair, "X-Forwarded-Proto": "https", Host: "home.pocket-cloud.dev" },
    });
    assert.equal(afterRevoke.status, 401);

    // 6. Rate-limiter triggers 429 after 5 failed attempts from same IP
    let got429 = false;
    for (let i = 0; i < 6; i += 1) {
      const r = await fetch(`${base}/_remote/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
        body: JSON.stringify({ passphrase: "wrong-passphrase-123456" }),
      });
      if (r.status === 429) got429 = true;
    }
    assert.equal(got429, true);
  } finally {
    await gw.stop();
    await upstream.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cloudflare pocket-cloud-router worker validates handles, serves portal, creates invites & claims handles", async () => {
  const workerUrl = pathToFileURL(path.resolve(__dirname, "..", "..", "cloudflare", "pocket-cloud-router", "worker.js")).href;
  const mod = await import(workerUrl);

  assert.equal(mod.validateHandle("home").ok, true);
  assert.equal(mod.validateHandle("alice-01").ok, true);
  assert.equal(mod.validateHandle("ab").ok, false);
  assert.equal(mod.validateHandle("admin").ok, false);
  assert.equal(mod.validateHandle("www").ok, false);

  // In-memory mock D1 database for Worker unit tests
  const dbRows = { handles: new Map(), invites: new Map(), audit: [] };
  function makeMockDb() {
    return {
      prepare(sql) {
        let params = [];
        return {
          bind(...args) {
            params = args;
            return this;
          },
          async first() {
            if (sql.includes("FROM handles WHERE handle")) {
              return dbRows.handles.get(params[0]) || null;
            }
            if (sql.includes("FROM invites WHERE code_hash")) {
              return [...dbRows.invites.values()].find((r) => r.code_hash === params[0]) || null;
            }
            return null;
          },
          async all() {
            if (sql.includes("FROM invites")) {
              return { results: [...dbRows.invites.values()] };
            }
            return { results: [] };
          },
          async run() {
            if (sql.startsWith("INSERT INTO invites")) {
              const [id, code_hash, label, max_uses, expires_at, created_at] = params;
              dbRows.invites.set(id, { id, code_hash, label, max_uses, uses: 0, expires_at, revoked: 0, created_at });
              return { meta: { changes: 1 } };
            }
            if (sql.startsWith("UPDATE invites SET uses = uses + 1")) {
              const inv = dbRows.invites.get(params[0]);
              if (!inv || inv.uses >= inv.max_uses || inv.revoked) return { meta: { changes: 0 } };
              inv.uses += 1;
              return { meta: { changes: 1 } };
            }
            if (sql.startsWith("INSERT INTO handles")) {
              const [handle, mode, tunnel_id, dns_record_id, cname_target, owner_hash, created_at] = params;
              dbRows.handles.set(handle, { handle, mode, tunnel_id, dns_record_id, cname_target, owner_hash, created_at });
              return { meta: { changes: 1 } };
            }
            if (sql.startsWith("DELETE FROM handles")) {
              const existed = dbRows.handles.delete(params[0]);
              return { meta: { changes: existed ? 1 : 0 } };
            }
            return { meta: { changes: 1 } };
          },
        };
      },
    };
  }

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/cfd_tunnel") && init.method === "POST") {
      return new Response(JSON.stringify({ success: true, result: { id: "tun-123", token: "tok-abc" } }), { status: 200 });
    }
    if (u.endsWith("/configurations") && init.method === "PUT") {
      return new Response(JSON.stringify({ success: true, result: {} }), { status: 200 });
    }
    if (u.endsWith("/dns_records") && init.method === "POST") {
      return new Response(JSON.stringify({ success: true, result: { id: "dns-123" } }), { status: 200 });
    }
    if (init.method === "DELETE") {
      return new Response(JSON.stringify({ success: true, result: {} }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  };

  const sampleMp4 = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const env = {
    DB: makeMockDb(),
    ASSETS: {
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/assets/pocket-cloud-tour.mp4") {
          return new Response(sampleMp4, { status: 200, headers: { ETag: '"mp4-etag"' } });
        }
        return new Response("Not found", { status: 404 });
      },
    },
    CF_ACCOUNT_ID: "acct-test",
    CF_ZONE_ID: "zone-test",
    CF_DOMAIN: "pocket-cloud.dev",
    CF_PROVISION_TOKEN: "prov-tok",
    ADMIN_API_SECRET: "admin-secret-xyz",
  };

  // Portal HTML ("What Is Pocket Cloud?" homepage + real Playwright walkthrough video + Junk Hardware story + stream isolation)
  const portalRes = await mod.handleRequest(new Request("https://pocket-cloud.dev/"), env, mockFetch);
  assert.equal(portalRes.status, 200);
  const portalHtml = await portalRes.text();
  assert.ok(portalHtml.includes('id="tour-video"'));
  assert.ok(portalHtml.includes("playsinline"));
  const mp4Idx = portalHtml.indexOf('/assets/pocket-cloud-tour.mp4" type="video/mp4"');
  const webmIdx = portalHtml.indexOf('/assets/pocket-cloud-tour.webm" type="video/webm"');
  assert.ok(mp4Idx > 0 && webmIdx > mp4Idx, "MP4 H.264 source must precede WebM fallback");
  assert.ok(portalHtml.includes("/assets/tour-poster.png"));
  assert.equal(portalHtml.includes("tour-canvas"), false);
  assert.equal(portalHtml.includes("youtube-nocookie.com"), false);
  assert.equal(/~\s*\d+W\b|\$\d+/i.test(portalHtml), false, "Portal must contain zero unproven wattage or dollar claims");
  assert.ok(portalHtml.includes("Junk Hardware, Made Awesome"));
  assert.ok(portalHtml.includes("What Is Pocket Cloud?"));
  assert.ok(portalHtml.includes("Streams Never Cross"));
  assert.ok(portalHtml.includes("https://github.com/tekjanson/pocket-cloud-public"));
  assert.ok(portalRes.headers.get("strict-transport-security"));

  // Favicon avoids 404 console errors
  const favRes = await mod.handleRequest(new Request("https://pocket-cloud.dev/favicon.ico"), env, mockFetch);
  assert.equal(favRes.status, 200);
  assert.ok((favRes.headers.get("content-type") || "").includes("image/svg+xml"));

  // Static video asset range handling (Safari/iOS requires HTTP 206 + Accept-Ranges: bytes)
  const headVid = await mod.handleRequest(new Request("https://pocket-cloud.dev/assets/pocket-cloud-tour.mp4", { method: "HEAD" }), env, mockFetch);
  assert.equal(headVid.status, 200);
  assert.equal(headVid.headers.get("accept-ranges"), "bytes");
  assert.equal(headVid.headers.get("content-type"), "video/mp4");
  assert.equal(headVid.headers.get("content-length"), String(sampleMp4.byteLength));

  const rangeVid = await mod.handleRequest(
    new Request("https://pocket-cloud.dev/assets/pocket-cloud-tour.mp4", { headers: { Range: "bytes=0-1" } }),
    env,
    mockFetch
  );
  assert.equal(rangeVid.status, 206);
  assert.equal(rangeVid.headers.get("accept-ranges"), "bytes");
  assert.equal(rangeVid.headers.get("content-range"), `bytes 0-1/${sampleMp4.byteLength}`);
  assert.equal(rangeVid.headers.get("content-length"), "2");
  assert.deepEqual(new Uint8Array(await rangeVid.arrayBuffer()), sampleMp4.slice(0, 2));

  const oobVid = await mod.handleRequest(
    new Request("https://pocket-cloud.dev/assets/pocket-cloud-tour.mp4", { headers: { Range: "bytes=99999-" } }),
    env,
    mockFetch
  );
  assert.equal(oobVid.status, 416);

  // Optional TOUR_YOUTUBE_ID switches tour player to privacy-enhanced YouTube embed
  const ytRes = await mod.handleRequest(
    new Request("https://pocket-cloud.dev/"),
    { ...env, TOUR_YOUTUBE_ID: "dQw4w9WgXcQ" },
    mockFetch
  );
  assert.equal(ytRes.status, 200);
  assert.ok((ytRes.headers.get("content-security-policy") || "").includes("frame-src https://www.youtube-nocookie.com"));
  const ytHtml = await ytRes.text();
  assert.ok(ytHtml.includes("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"));

  // Admin invite requires bearer
  const unauthInv = await mod.handleRequest(new Request("https://pocket-cloud.dev/api/admin/invites", { method: "POST" }), env, mockFetch);
  assert.equal(unauthInv.status, 401);

  const invRes = await mod.handleRequest(
    new Request("https://pocket-cloud.dev/api/admin/invites", {
      method: "POST",
      headers: { Authorization: "Bearer admin-secret-xyz", "Content-Type": "application/json" },
      body: JSON.stringify({ label: "alice", maxUses: 1 }),
    }),
    env,
    mockFetch
  );
  assert.equal(invRes.status, 201);
  const invData = await invRes.json();
  assert.ok(invData.inviteCode.startsWith("pc_"));

  // Claim handle with valid invite
  const claimRes = await mod.handleRequest(
    new Request("https://pocket-cloud.dev/api/handles/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "alice", inviteCode: invData.inviteCode }),
    }),
    env,
    mockFetch
  );
  assert.equal(claimRes.status, 201);
  const claimData = await claimRes.json();
  assert.equal(claimData.url, "https://alice.pocket-cloud.dev");
  assert.equal(claimData.tunnelToken, "tok-abc");

  // Reusing 1-use invite fails
  const reuseRes = await mod.handleRequest(
    new Request("https://pocket-cloud.dev/api/handles/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ handle: "bob", inviteCode: invData.inviteCode }),
    }),
    env,
    mockFetch
  );
  assert.equal(reuseRes.status, 403);

  // Handle check validates syntax cleanly WITHOUT exposing whether a handle is registered (anti-enumeration)
  const checkRes = await mod.handleRequest(new Request("https://pocket-cloud.dev/api/handles/alice/check"), env, mockFetch);
  assert.equal(checkRes.status, 200);
  const checkData = await checkRes.json();
  assert.equal(checkData.valid, true);
  assert.equal("exists" in checkData, false);

  // Owner manageToken can delete handle
  const delRes = await mod.handleRequest(
    new Request("https://pocket-cloud.dev/api/handles/alice", {
      method: "DELETE",
      headers: { "X-Manage-Token": claimData.manageToken },
    }),
    env,
    mockFetch
  );
  assert.equal(delRes.status, 200);
});

test("qr-encode builds ISO/IEC 18004 V1-V10 matrices with exact geometry, RS syndromes, and full matrix decode round-trip", () => {
  const qrMod = require("../../agent/qr-encode");

  assert.equal(qrMod.bchFormatBits(0), 0x5412);
  assert.equal(qrMod.bchFormatBits(1), 0x5125);
  assert.equal(qrMod.bchFormatBits(7), 0x4aa0);
  assert.equal(qrMod.bchVersionBits(7), 0x07c94);
  assert.equal(qrMod.bchVersionBits(10), 0x0a4d3);

  function maskAt(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function decodeMatrixRoundTrip(modules) {
    const s = modules.length;
    const version = (s - 17) / 4;
    const spec = qrMod.LEVEL_M_SPECS[version];
    assert.ok(spec, `Unsupported QR size ${s}`);

    // Verify finder patterns, dark module, timing & alignment center/edges
    assert.equal(modules[0][0], true);
    assert.equal(modules[0][s - 1], true);
    assert.equal(modules[s - 1][0], true);
    assert.equal(modules[s - 8][8], true);
    assert.equal(modules[6][8], true);
    assert.equal(modules[6][9], false);

    // Read both 15-bit Format Info copies directly from the matrix & assert parity
    const tlCoords = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    const splitCoords = [
      [s - 1, 8], [s - 2, 8], [s - 3, 8], [s - 4, 8], [s - 5, 8], [s - 6, 8], [s - 7, 8],
      [8, s - 8], [8, s - 7], [8, s - 6], [8, s - 5], [8, s - 4], [8, s - 3], [8, s - 2], [8, s - 1],
    ];
    let fmtA = 0;
    let fmtB = 0;
    for (let i = 0; i < 15; i += 1) {
      fmtA = (fmtA << 1) | (modules[tlCoords[i][0]][tlCoords[i][1]] ? 1 : 0);
      fmtB = (fmtB << 1) | (modules[splitCoords[i][0]][splitCoords[i][1]] ? 1 : 0);
    }
    assert.equal(fmtA, fmtB, "Top-left and split format info copies must match");
    const unmaskedFmt = fmtA ^ 0x5412;
    const ecBits = (unmaskedFmt >>> 13) & 0x03;
    const mask = (unmaskedFmt >>> 10) & 0x07;
    assert.equal(ecBits, 0, "Expected EC Level M (00)");
    assert.equal(fmtA, qrMod.bchFormatBits(mask));

    if (version >= 7) {
      let verA = 0;
      let verB = 0;
      for (let i = 17; i >= 0; i -= 1) {
        const a = Math.floor(i / 3);
        const b = s - 11 + (i % 3);
        verA = (verA << 1) | (modules[a][b] ? 1 : 0);
        verB = (verB << 1) | (modules[b][a] ? 1 : 0);
      }
      assert.equal(verA, verB);
      assert.equal(verA, qrMod.bchVersionBits(version));
    }

    // Reconstruct function reserved map and read zigzag bits
    const grid = qrMod.createEmptyGrid(s);
    qrMod.setupFunctionPatterns(grid, spec);
    const bits = [];
    let upward = true;
    for (let rightCol = s - 1; rightCol >= 1; rightCol -= 2) {
      if (rightCol === 6) rightCol = 5;
      for (let step = 0; step < s; step += 1) {
        const r = upward ? s - 1 - step : step;
        for (let dc = 0; dc <= 1; dc += 1) {
          const c = rightCol - dc;
          if (grid.reserved[r][c]) continue;
          const modVal = modules[r][c] ? 1 : 0;
          bits.push(modVal ^ (maskAt(mask, r, c) ? 1 : 0));
        }
      }
      upward = !upward;
    }

    const totalDataCw = spec.blocks.reduce((sum, [cnt, w]) => sum + cnt * w, 0);
    const totalEcCw = spec.blocks.reduce((sum, [cnt]) => sum + cnt * spec.ecPerBlock, 0);
    assert.equal(bits.length, (totalDataCw + totalEcCw) * 8 + spec.remainder, `Exact bit budget for V${version}`);

    const codewords = [];
    for (let i = 0; i + 8 <= (totalDataCw + totalEcCw) * 8; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
      codewords.push(byte);
    }

    // De-interleave blocks and check RS zero syndromes
    const dataBlocks = spec.blocks.flatMap(([cnt, w]) => Array.from({ length: cnt }, () => []));
    const ecBlocks = spec.blocks.flatMap(([cnt]) => Array.from({ length: cnt }, () => []));
    const blockTargets = spec.blocks.flatMap(([cnt, w]) => Array.from({ length: cnt }, () => w));
    let cwIdx = 0;
    const maxDataLen = Math.max(...blockTargets);
    for (let col = 0; col < maxDataLen; col += 1) {
      for (let b = 0; b < dataBlocks.length; b += 1) {
        if (col < blockTargets[b]) dataBlocks[b].push(codewords[cwIdx++]);
      }
    }
    for (let e = 0; e < spec.ecPerBlock; e += 1) {
      for (let b = 0; b < ecBlocks.length; b += 1) ecBlocks[b].push(codewords[cwIdx++]);
    }
    for (let b = 0; b < dataBlocks.length; b += 1) {
      const fullBlock = [...dataBlocks[b], ...ecBlocks[b]];
      for (let rootIdx = 0; rootIdx < spec.ecPerBlock; rootIdx += 1) {
        let evalVal = 0;
        const root = qrMod.GF_EXP[rootIdx];
        for (const cw of fullBlock) evalVal = qrMod.gfMul(evalVal, root) ^ cw;
        assert.equal(evalVal, 0, `Non-zero RS syndrome V${version} block ${b} root ${rootIdx}`);
      }
    }

    const dataStreamBits = [];
    for (const blk of dataBlocks) {
      for (const cw of blk) for (let i = 7; i >= 0; i -= 1) dataStreamBits.push((cw >>> i) & 1);
    }
    const readBits = (pos, n) => {
      let v = 0;
      for (let i = 0; i < n; i += 1) v = (v << 1) | dataStreamBits[pos + i];
      return v;
    };
    const mode = readBits(0, 4);
    assert.equal(mode, 4, "Expected Byte mode (0100)");
    const lenBits = version <= 9 ? 8 : 16;
    const byteLen = readBits(4, lenBits);
    const out = Buffer.alloc(byteLen);
    for (let i = 0; i < byteLen; i += 1) {
      out[i] = readBits(4 + lenBits + i * 8, 8);
    }
    return out.toString("utf8");
  }

  // Verify every Version 1..10 free-module budget & round-trip decode
  for (let v = 1; v <= 10; v += 1) {
    const spec = qrMod.LEVEL_M_SPECS[v];
    const totalDataCw = spec.blocks.reduce((sum, [cnt, w]) => sum + cnt * w, 0);
    const maxBytes = totalDataCw - (v <= 9 ? 2 : 3);
    const payload = `V${v}:` + "x".repeat(maxBytes - (`V${v}:`).length);
    const qr = qrMod.encodeQrMatrix(payload);
    assert.equal(qr.version, v);
    assert.equal(decodeMatrixRoundTrip(qr.modules), payload);
  }

  const otpUri = "otpauth://totp/Pocket%20Cloud%3Ahome.pocket-cloud.dev?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Pocket+Cloud&algorithm=SHA1&digits=6&period=30";
  const otpQr = qrMod.encodeQrMatrix(otpUri);
  assert.equal(otpQr.version, 8);
  assert.equal(decodeMatrixRoundTrip(otpQr.modules), otpUri);

  const svg = qrMod.renderQrSvg(otpUri);
  assert.ok(svg.startsWith("<svg "));
  assert.ok(svg.includes('<path fill="#000000" d="M'));
  assert.ok(svg.endsWith("</svg>"));

  const ascii = qrMod.renderQrAscii(otpUri, { ansi: false });
  assert.ok(ascii.includes("█"));
});

test("remote-gateway /_remote/security serves QR TOTP enrollment and passphrase rotation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-remote-sec-ui-"));
  const gw = createRemoteGateway({
    port: 0,
    upstreamPort: 1,
    clusterDir: tmpDir,
  });
  await gw.auth.setPassphrase("initial-remote-passphrase-12345");
  gw.auth.setHandle("home");
  const addr = await gw.start();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // Unauthenticated requests blocked
    const secUnauth = await fetch(`${base}/_remote/security`, {
      headers: { Accept: "text/html" },
      redirect: "manual",
    });
    assert.equal(secUnauth.status, 302);
    const setupUnauth = await fetch(`${base}/_remote/api/totp/setup`, { method: "POST" });
    assert.equal(setupUnauth.status, 401);

    // Sign in
    const login = await fetch(`${base}/_remote/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "initial-remote-passphrase-12345" }),
    });
    assert.equal(login.status, 200);
    const cookiePair = (login.headers.get("set-cookie") || "").split(";")[0];

    // Load /_remote/security
    const secRes = await fetch(`${base}/_remote/security`, { headers: { Cookie: cookiePair } });
    assert.equal(secRes.status, 200);
    const secHtml = await secRes.text();
    assert.ok(secHtml.includes("Generate Authenticator QR Code"));

    // Setup generates pending QR SVG + otpauth URI
    const setupRes = await fetch(`${base}/_remote/api/totp/setup`, {
      method: "POST",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(setupRes.status, 200);
    const setupData = await setupRes.json();
    assert.equal(setupData.ok, true);
    assert.ok(setupData.otpauthUri.startsWith("otpauth://totp/"));
    assert.ok(setupData.qrSvg.startsWith("<svg "));
    assert.equal(gw.auth.getStatus().totpEnabled, false);

    // Invalid code rejected
    const badVerify = await fetch(`${base}/_remote/api/totp/verify`, {
      method: "POST",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ code: "000000" }),
    });
    assert.equal(badVerify.status, 400);
    assert.equal(gw.auth.getStatus().totpEnabled, false);

    // Valid code enables 2FA
    const step = Math.floor(Date.now() / 1000 / 30);
    const goodCode = gw.auth.computeTotpAtStep(setupData.secretBase32, step);
    const okVerify = await fetch(`${base}/_remote/api/totp/verify`, {
      method: "POST",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ code: goodCode }),
    });
    assert.equal(okVerify.status, 200);
    assert.equal(gw.auth.getStatus().totpEnabled, true);

    // Login without TOTP now fails
    const loginNoTotp = await fetch(`${base}/_remote/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "initial-remote-passphrase-12345" }),
    });
    assert.equal(loginNoTotp.status, 401);

    // Disable 2FA requires current passphrase
    const badDisable = await fetch(`${base}/_remote/api/totp/disable`, {
      method: "POST",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "wrong-passphrase-12345" }),
    });
    assert.equal(badDisable.status, 401);

    const okDisable = await fetch(`${base}/_remote/api/totp/disable`, {
      method: "POST",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "initial-remote-passphrase-12345" }),
    });
    assert.equal(okDisable.status, 200);
    assert.equal(gw.auth.getStatus().totpEnabled, false);

    // Rotate passphrase keeps current session alive via new cookie & invalidates old cookie
    const rotRes = await fetch(`${base}/_remote/api/passphrase`, {
      method: "POST",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({
        currentPassphrase: "initial-remote-passphrase-12345",
        newPassphrase: "rotated-remote-passphrase-67890",
      }),
    });
    assert.equal(rotRes.status, 200);
    const newCookiePair = (rotRes.headers.get("set-cookie") || "").split(";")[0];
    const oldSessCheck = await fetch(`${base}/_remote/api/session`, { headers: { Cookie: cookiePair } });
    assert.equal(oldSessCheck.status, 401);
    const newSessCheck = await fetch(`${base}/_remote/api/session`, { headers: { Cookie: newCookiePair } });
    assert.equal(newSessCheck.status, 200);
  } finally {
    await gw.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("remote-gateway scoped even-caster device tokens enforce strict /even-caster/api/* isolation and revocation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-remote-devtok-"));
  const receivedPaths = [];
  const receivedSecFetch = [];
  const upstream = http.createServer((req, res) => {
    receivedPaths.push(`${req.method} ${req.url}`);
    receivedSecFetch.push(req.headers["sec-fetch-site"] || null);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const gw = createRemoteGateway({
    port: 0,
    upstreamPort: upPort,
    clusterDir: tmpDir,
  });
  await gw.auth.setPassphrase("device-token-passphrase-12345");
  gw.auth.setHandle("demo");
  const secret = gw.auth.generateTotpSecret();
  gw.auth.enableTotp(secret);
  const addr = await gw.start();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // Preflight OPTIONS on /_remote/api/device-token and /even-caster/api/hud/stream
    const optDev = await fetch(`${base}/_remote/api/device-token`, {
      method: "OPTIONS",
      headers: { Origin: "https://evenhub.local", "Access-Control-Request-Method": "POST" },
    });
    assert.equal(optDev.status, 204);
    assert.equal(optDev.headers.get("access-control-allow-origin"), "*");

    const optHud = await fetch(`${base}/even-caster/api/hud/stream`, {
      method: "OPTIONS",
      headers: { Origin: "https://evenhub.local", "Access-Control-Request-Method": "GET" },
    });
    assert.equal(optHud.status, 204);
    assert.equal(optHud.headers.get("access-control-allow-origin"), "*");

    // Bad TOTP rejected
    const badRes = await fetch(`${base}/_remote/api/device-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evenhub.local", "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ passphrase: "device-token-passphrase-12345", totp: "000000" }),
    });
    assert.equal(badRes.status, 401);
    assert.equal(badRes.headers.get("access-control-allow-origin"), "*");

    // Valid passphrase + TOTP issues scoped pcg2.even-caster.* token
    const step = Math.floor(Date.now() / 1000 / 30);
    const code = gw.auth.computeTotpAtStep(secret, step);
    const tokRes = await fetch(`${base}/_remote/api/device-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evenhub.local", "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ passphrase: "device-token-passphrase-12345", totp: code }),
    });
    assert.equal(tokRes.status, 200);
    const tokData = await tokRes.json();
    assert.equal(tokData.ok, true);
    assert.equal(tokData.scope, "even-caster");
    assert.ok(tokData.token.startsWith("pcg2.even-caster."));

    // Scoped Bearer token accesses /even-caster/api/* including cross-site POST with CORS
    const okGet = await fetch(`${base}/even-caster/api/health`, {
      headers: { Authorization: `Bearer ${tokData.token}`, Origin: "https://evenhub.local" },
    });
    assert.equal(okGet.status, 200);
    assert.equal(okGet.headers.get("access-control-allow-origin"), "*");

    const okPost = await fetch(`${base}/even-caster/api/hud/scene`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokData.token}`,
        Origin: "https://evenhub.local",
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Test" }),
    });
    assert.equal(okPost.status, 200);

    // OpenAI-compatible Even AI routes (/even-caster/api/v1/*) also work with scoped Bearer token
    const okModels = await fetch(`${base}/even-caster/api/v1/models`, {
      headers: { Authorization: `Bearer ${tokData.token}`, Origin: "https://evenhub.local" },
    });
    assert.equal(okModels.status, 200);

    const okChat = await fetch(`${base}/even-caster/api/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokData.token}`,
        Origin: "https://evenhub.local",
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "pocket-cloud-agy", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(okChat.status, 200);

    // Root OpenAI-compatible aliases (/v1/models, /v1/chat/completions) also work with scoped Bearer token and rewrite to /even-caster/api/v1/*
    const rootModels = await fetch(`${base}/v1/models`, {
      headers: { Authorization: `Bearer ${tokData.token}`, Origin: "https://evenhub.local" },
    });
    assert.equal(rootModels.status, 200);

    const rootChat = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokData.token}`,
        Origin: "https://evenhub.local",
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "openclaw", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rootChat.status, 200);

    // Scoped Bearer token MUST BE BLOCKED on all other routes
    for (const blockedPath of ["/api/status", "/_remote/api/session", "/home-hub/api/overview", "/even-caster/../api/status"]) {
      const blocked = await fetch(`${base}${blockedPath}`, {
        headers: { Authorization: `Bearer ${tokData.token}`, Origin: "https://evenhub.local" },
      });
      assert.equal(blocked.status, 401, `Expected 401 for ${blockedPath}, got ${blocked.status}`);
    }
    assert.deepStrictEqual(receivedPaths, [
      "GET /even-caster/api/health",
      "POST /even-caster/api/hud/scene",
      "GET /even-caster/api/v1/models",
      "POST /even-caster/api/v1/chat/completions",
      "GET /even-caster/api/v1/models",
      "POST /even-caster/api/v1/chat/completions",
    ]);
    assert.deepStrictEqual(receivedSecFetch, [null, null, null, null, null, null]);

    // revokeAllSessions immediately invalidates the device token
    gw.auth.revokeAllSessions();
    const revokedRes = await fetch(`${base}/even-caster/api/health`, {
      headers: { Authorization: `Bearer ${tokData.token}` },
    });
    assert.equal(revokedRes.status, 401);
  } finally {
    await gw.stop();
    await new Promise((r) => upstream.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("remote-gateway Google Smart Home OAuth 2.0 flow and strict fulfillment-only Bearer isolation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-remote-gsh-"));
  const receivedPaths = [];
  const upstream = http.createServer((req, res) => {
    receivedPaths.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ requestId: "r1", payload: { devices: [] } }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const gw = createRemoteGateway({
    port: 0,
    upstreamPort: upPort,
    clusterDir: tmpDir,
  });
  await gw.auth.setPassphrase("google-home-oauth-passphrase-123");
  gw.auth.setHandle("demo");
  const secret = gw.auth.generateTotpSecret();
  gw.auth.enableTotp(secret);
  const addr = await gw.start();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Unconfigured google-smarthome rejects authorize and fulfillment
    const unconfAuth = await fetch(
      `${base}/_remote/oauth/authorize?response_type=code&client_id=abc&redirect_uri=https://oauth-redirect.googleusercontent.com/r/demo-proj&state=s1`
    );
    assert.equal(unconfAuth.status, 503);

    // 2. Configure credentials with projectId lock
    const creds = gw.googleOAuth.ensureConfigured({ projectId: "demo-proj" });
    assert.ok(creds.clientId.startsWith("pc-gh-"));
    assert.ok(creds.clientSecret.length >= 32);

    // 3. Reject open redirect / non-Google redirect_uri and mismatched projectId
    const badRedirect = await fetch(
      `${base}/_remote/oauth/authorize?response_type=code&client_id=${encodeURIComponent(creds.clientId)}&redirect_uri=${encodeURIComponent("https://evil.example.com/cb")}&state=s1`
    );
    assert.equal(badRedirect.status, 400);

    const wrongProjectRedirect = await fetch(
      `${base}/_remote/oauth/authorize?response_type=code&client_id=${encodeURIComponent(creds.clientId)}&redirect_uri=${encodeURIComponent("https://oauth-redirect.googleusercontent.com/r/other-proj")}&state=s1`
    );
    assert.equal(wrongProjectRedirect.status, 400);

    // 4. Valid GET /_remote/oauth/authorize renders HTML login/consent form
    const validRedirect = "https://oauth-redirect.googleusercontent.com/r/demo-proj";
    const getAuth = await fetch(
      `${base}/_remote/oauth/authorize?response_type=code&client_id=${encodeURIComponent(creds.clientId)}&redirect_uri=${encodeURIComponent(validRedirect)}&state=xyz-123`
    );
    assert.equal(getAuth.status, 200);
    const html = await getAuth.text();
    assert.ok(html.includes("Link Google Home to Pocket Cloud Lights"));

    // 5. POST /_remote/oauth/authorize with invalid TOTP fails 401
    const badTotpPost = await fetch(`${base}/_remote/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: creds.clientId,
        redirect_uri: validRedirect,
        state: "xyz-123",
        passphrase: "google-home-oauth-passphrase-123",
        totp: "000000",
      }),
    });
    assert.equal(badTotpPost.status, 401);

    // 6. POST /_remote/oauth/authorize with valid passphrase + TOTP issues redirectUrl with single-use code
    const step = Math.floor(Date.now() / 1000 / 30);
    const totpCode = gw.auth.computeTotpAtStep(secret, step);
    const okAuthPost = await fetch(`${base}/_remote/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: creds.clientId,
        redirect_uri: validRedirect,
        state: "xyz-123",
        passphrase: "google-home-oauth-passphrase-123",
        totp: totpCode,
      }),
    });
    assert.equal(okAuthPost.status, 200);
    const authPostData = await okAuthPost.json();
    assert.equal(authPostData.ok, true);
    const redirUrl = new URL(authPostData.redirectUrl);
    assert.equal(redirUrl.origin + redirUrl.pathname, validRedirect);
    assert.equal(redirUrl.searchParams.get("state"), "xyz-123");
    const authCode = redirUrl.searchParams.get("code");
    assert.ok(authCode && authCode.length >= 32);

    // 7. Exchange authorization_code via application/x-www-form-urlencoded (cross-site allowed for Google backend)
    const tokForm = new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      redirect_uri: validRedirect,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
    });
    const tokRes = await fetch(`${base}/_remote/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Sec-Fetch-Site": "cross-site",
      },
      body: tokForm.toString(),
    });
    assert.equal(tokRes.status, 200);
    const tokData = await tokRes.json();
    assert.equal(tokData.token_type, "Bearer");
    assert.ok(tokData.access_token.startsWith("pcg2.google-smarthome."));
    assert.ok(tokData.refresh_token.startsWith("pcg2.google-smarthome-refresh."));
    assert.equal(tokData.expires_in, 30 * 86400);

    // 8. Reusing the same authorization_code fails
    const replayRes = await fetch(`${base}/_remote/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokForm.toString(),
    });
    assert.equal(replayRes.status, 400);
    assert.equal((await replayRes.json()).error, "invalid_grant");

    // 9. Refresh token exchange via HTTP Basic Auth issues a fresh access_token
    const basicCreds = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString("base64");
    const refreshRes = await fetch(`${base}/_remote/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basicCreds}`,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokData.refresh_token,
      }).toString(),
    });
    assert.equal(refreshRes.status, 200);
    const refreshData = await refreshRes.json();
    assert.ok(refreshData.access_token.startsWith("pcg2.google-smarthome."));
    assert.equal(refreshData.expires_in, 30 * 86400);

    // 10. access_token succeeds on POST /api/google-smarthome/fulfillment
    const fulfillOk = await fetch(`${base}/api/google-smarthome/fulfillment`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${refreshData.access_token}`,
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
      },
      body: JSON.stringify({ requestId: "r1", inputs: [{ intent: "action.devices.SYNC" }] }),
    });
    assert.equal(fulfillOk.status, 200);

    // 11. refresh_token is rejected on fulfillment with RFC 6750 WWW-Authenticate header and inspectRawDeviceToken reasons
    const refreshCheck = gw.auth.inspectRawDeviceToken(tokData.refresh_token, { requiredScope: "google-smarthome" });
    assert.equal(refreshCheck.ok, false);
    assert.equal(refreshCheck.reason, "wrong_scope");

    const pastMs = Date.now() - 4000 * 1000;
    const expiredTok = gw.auth.issueDeviceToken({ scope: "google-smarthome", ttlSec: 300, nowMs: pastMs });
    const expiredCheck = gw.auth.inspectRawDeviceToken(expiredTok.token, { requiredScope: "google-smarthome" });
    assert.equal(expiredCheck.ok, false);
    assert.equal(expiredCheck.reason, "expired");

    const refreshOnFulfill = await fetch(`${base}/api/google-smarthome/fulfillment`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokData.refresh_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ requestId: "r2", inputs: [{ intent: "action.devices.SYNC" }] }),
    });
    assert.equal(refreshOnFulfill.status, 401);
    const wwwAuth = refreshOnFulfill.headers.get("www-authenticate") || "";
    assert.ok(wwwAuth.includes("Bearer") && wwwAuth.includes("invalid_token"), `Expected RFC 6750 WWW-Authenticate header, got: ${wwwAuth}`);

    const expiredOnFulfill = await fetch(`${base}/api/google-smarthome/fulfillment`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${expiredTok.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ requestId: "r2b", inputs: [{ intent: "action.devices.SYNC" }] }),
    });
    assert.equal(expiredOnFulfill.status, 401);
    const wwwAuthExp = expiredOnFulfill.headers.get("www-authenticate") || "";
    assert.ok(wwwAuthExp.includes("Bearer") && wwwAuthExp.includes("invalid_token"));

    // 12. access_token is strictly blocked on every other endpoint
    for (const blocked of [
      { method: "GET", path: "/api/status" },
      { method: "POST", path: "/api/exec" },
      { method: "GET", path: "/home-hub/api/overview" },
      { method: "GET", path: "/even-caster/api/health" },
      { method: "GET", path: "/" },
      { method: "GET", path: "/api/google-smarthome/fulfillment" },
    ]) {
      const r = await fetch(`${base}${blocked.path}`, {
        method: blocked.method,
        headers: { Authorization: `Bearer ${refreshData.access_token}` },
      });
      assert.equal(r.status, 401, `Expected 401 for ${blocked.method} ${blocked.path}, got ${r.status}`);
    }
    assert.deepStrictEqual(receivedPaths, ["POST /api/google-smarthome/fulfillment"]);

    // 13. revokeAllSessions invalidates both access_token and refresh_token
    gw.auth.revokeAllSessions();
    const afterRevokeFulfill = await fetch(`${base}/api/google-smarthome/fulfillment`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${refreshData.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ requestId: "r3", inputs: [{ intent: "action.devices.SYNC" }] }),
    });
    assert.equal(afterRevokeFulfill.status, 401);

    const afterRevokeRefresh = await fetch(`${base}/_remote/oauth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${basicCreds}`,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokData.refresh_token,
      }).toString(),
    });
    assert.equal(afterRevokeRefresh.status, 400);
  } finally {
    await gw.stop();
    await new Promise((r) => upstream.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("remote-gateway enforces scoped Bearer tokens for riddles-diary API and isolates from even-caster/cluster routes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-remote-riddles-test-"));
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, xClusterToken: req.headers["x-cluster-token"] || null });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const gw = createRemoteGateway({
    port: 0,
    upstreamPort: upPort,
    clusterDir: tmpDir,
    resolveClusterToken: () => "local-secret-cluster-token-123",
  });
  await gw.auth.setPassphrase("test-passphrase-riddles-1234");
  gw.auth.setHandle("demo");
  const addr = await gw.start();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Mint a riddles-diary scoped device token via /_remote/api/device-token
    const tokResp = await fetch(`${base}/_remote/api/device-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passphrase: "test-passphrase-riddles-1234", scope: "riddles-diary" }),
    });
    assert.equal(tokResp.status, 200);
    const tokData = await tokResp.json();
    assert.equal(tokData.ok, true);
    assert.equal(tokData.scope, "riddles-diary");
    assert.ok(tokData.token.startsWith("pcg2.riddles-diary."));

    // 2. riddles-diary token works on /riddles-diary/api/health and /riddles-diary/api/respond-stream
    const healthOk = await fetch(`${base}/riddles-diary/api/health`, {
      headers: { Authorization: `Bearer ${tokData.token}`, Origin: "https://demo.pocket-cloud.dev" },
    });
    assert.equal(healthOk.status, 200);

    const streamOk = await fetch(`${base}/riddles-diary/api/respond-stream`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokData.token}`,
        Origin: "https://demo.pocket-cloud.dev",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ voiceTranscript: "hello" }),
    });
    assert.equal(streamOk.status, 200);

    // 3. riddles-diary token is rejected on /even-caster/api/state, /api/status, and /riddles-diary/
    for (const blocked of ["/even-caster/api/state", "/api/status", "/riddles-diary/"]) {
      const r = await fetch(`${base}${blocked}`, {
        headers: { Authorization: `Bearer ${tokData.token}`, Origin: "https://demo.pocket-cloud.dev" },
      });
      assert.equal(r.status, 401, `Expected 401 on ${blocked}, got ${r.status}`);
    }

    // 4. even-caster token is rejected on /riddles-diary/api/health
    const evenTok = gw.auth.issueDeviceToken({ scope: "even-caster" }).token;
    const crossScope = await fetch(`${base}/riddles-diary/api/health`, {
      headers: { Authorization: `Bearer ${evenTok}`, Origin: "https://demo.pocket-cloud.dev" },
    });
    assert.equal(crossScope.status, 401);

    assert.equal(seen.length, 2);
    assert.ok(seen[0].xClusterToken && seen[0].xClusterToken.length >= 16);
    assert.equal(seen[0].xClusterToken, seen[1].xClusterToken);
  } finally {
    await gw.stop();
    await new Promise((r) => upstream.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("remote-gateway preserves pocket-call deep-link query strings on login redirect and scopes X-Callback-Token strictly to trigger", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-remote-cb-"));
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      xCallbackToken: req.headers["x-callback-token"] || null,
      xClusterToken: req.headers["x-cluster-token"] || null,
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const gw = createRemoteGateway({
    port: 0,
    upstreamPort: upPort,
    clusterDir: tmpDir,
    resolveClusterToken: () => "local-secret-cluster-token-123",
  });
  await gw.auth.setPassphrase("test-passphrase-callback-1234");
  gw.auth.setHandle("demo");
  const addr = await gw.start();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Login redirect preserves ?action=callback&callbackId=...&workloadId=...
    const htmlRedirect = await fetch(
      `${base}/pocket-call/?action=callback&callbackId=cb_test_1&workloadId=wl_test_1`,
      { headers: { Accept: "text/html" }, redirect: "manual" }
    );
    assert.equal(htmlRedirect.status, 302);
    const loc = htmlRedirect.headers.get("location") || "";
    assert.match(loc, /^\/_remote\/login\?next=/);
    const nextDecoded = decodeURIComponent(loc.split("next=")[1] || "");
    assert.equal(nextDecoded, "/pocket-call/?action=callback&callbackId=cb_test_1&workloadId=wl_test_1");

    // 2. X-Callback-Token (>=24 chars) is allowed strictly on POST /pocket-call/api/callbacks/:id/trigger (even cross-site)
    const validTrig = await fetch(`${base}/pocket-call/api/callbacks/cb_test_1/trigger`, {
      method: "POST",
      headers: {
        "X-Callback-Token": "1799999999999.0123456789abcdef0123456789abcdef",
        "Sec-Fetch-Site": "cross-site",
      },
    });
    assert.equal(validTrig.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "/pocket-call/api/callbacks/cb_test_1/trigger");
    assert.equal(seen[0].xCallbackToken, "1799999999999.0123456789abcdef0123456789abcdef");

    // 3. X-Callback-Token is rejected on all other routes or when too short
    for (const bad of [
      { method: "GET", url: "/pocket-call/api/callbacks/cb_test_1" },
      { method: "POST", url: "/pocket-call/api/workloads/kickoff" },
      { method: "GET", url: "/api/status" },
    ]) {
      const r = await fetch(`${base}${bad.url}`, {
        method: bad.method,
        headers: { "X-Callback-Token": "1799999999999.0123456789abcdef0123456789abcdef" },
      });
      assert.equal(r.status, 401, `Expected 401 for ${bad.method} ${bad.url}, got ${r.status}`);
    }

    const shortTok = await fetch(`${base}/pocket-call/api/callbacks/cb_test_1/trigger`, {
      method: "POST",
      headers: { "X-Callback-Token": "short" },
    });
    assert.equal(shortTok.status, 401);
  } finally {
    await gw.stop();
    await new Promise((r) => upstream.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("remote-gateway tears down upstream SSE stream promptly when client disconnects", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-remote-sse-"));
  let upstreamClosedResolve = null;
  const upstreamClosed = new Promise((resolve) => {
    upstreamClosedResolve = resolve;
  });
  const activeUpstreamRes = new Set();

  const upstream = http.createServer((req, res) => {
    if (req.url === "/pocket-call/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      res.write("event: ready\ndata: {\"ok\":true}\n\n");
      activeUpstreamRes.add(res);
      res.once("close", () => {
        activeUpstreamRes.delete(res);
        upstreamClosedResolve(true);
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const gw = createRemoteGateway({
    port: 0,
    upstreamPort: upPort,
    clusterDir: tmpDir,
    resolveClusterToken: () => "local-secret-cluster-token-123",
  });
  await gw.auth.setPassphrase("test-passphrase-sse-teardown-1234");
  const addr = await gw.start();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const loginRes = await fetch(`${base}/_remote/api/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.77",
      },
      body: JSON.stringify({ passphrase: "test-passphrase-sse-teardown-1234" }),
    });
    assert.equal(loginRes.status, 200);
    const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";")[0];
    assert.ok(cookiePair.startsWith("pc_remote="), `Unexpected login cookie: ${cookiePair}`);

    await new Promise((resolve, reject) => {
      const clientReq = http.get(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path: "/pocket-call/api/events",
          headers: {
            Accept: "text/event-stream",
            Cookie: cookiePair,
          },
        },
        (clientRes) => {
          assert.equal(clientRes.statusCode, 200);
          let buf = "";
          clientRes.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            if (buf.includes("event: ready")) {
              clientReq.destroy();
              resolve();
            }
          });
          clientRes.on("error", () => {});
        }
      );
      clientReq.on("error", () => {});
      setTimeout(() => reject(new Error("Timed out waiting for SSE ready")), 3000);
    });

    const closedQuickly = await Promise.race([
      upstreamClosed,
      new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    assert.equal(closedQuickly, true, "Expected upstream SSE response to close within 1000ms after client disconnect");
  } finally {
    for (const r of activeUpstreamRes) {
      try { r.destroy(); } catch {}
    }
    await gw.stop();
    await new Promise((r) => upstream.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("remote-gateway corporate proxy CSRF same-origin check, HSTS/trust metadata, and router worker routes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-remote-corp-test-"));
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      secFetchSite: req.headers["sec-fetch-site"] || null,
      origin: req.headers.origin || null,
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = upstream.address().port;

  const gw = createRemoteGateway({
    port: 0,
    upstreamPort: upPort,
    clusterDir: tmpDir,
    clusterToken: "local-secret-cluster-token-123",
  });
  await gw.auth.setPassphrase("correct-horse-battery-staple-99");
  gw.auth.setHandle("home");
  const addr = await gw.start();

  function rawReq(method, reqPath, headers = {}, body = null) {
    return new Promise((resolve, reject) => {
      const payload = body !== null ? Buffer.from(body, "utf8") : null;
      const reqHeaders = { ...headers };
      if (payload) reqHeaders["Content-Length"] = String(payload.length);
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: addr.port,
          path: reqPath,
          method,
          headers: reqHeaders,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });
        }
      );
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  try {
    const baseHttpsHeaders = {
      Host: "home.pocket-cloud.dev",
      "X-Forwarded-Proto": "https",
    };

    // 1. Cross-site mutation with missing, null, or mismatched Origin MUST still return 403
    const loginBody = JSON.stringify({ passphrase: "correct-horse-battery-staple-99" });
    for (const extra of [
      {},
      { Origin: "null" },
      { Origin: "https://evil.example" },
      { Origin: "http://home.pocket-cloud.dev" },
    ]) {
      const r = await rawReq(
        "POST",
        "/_remote/api/login",
        {
          ...baseHttpsHeaders,
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "cross-site",
          ...extra,
        },
        loginBody
      );
      assert.equal(r.status, 403, `Expected 403 for Origin=${extra.Origin || "<missing>"}`);
      assert.equal(r.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");
    }

    // 2. Exact same-origin Origin matching Host & scheme passes login and proxied POST, stripping sec-fetch-site
    const okLogin = await rawReq(
      "POST",
      "/_remote/api/login",
      {
        ...baseHttpsHeaders,
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
        Origin: "https://home.pocket-cloud.dev",
      },
      loginBody
    );
    assert.equal(okLogin.status, 200);
    const cookiePair = String(okLogin.headers["set-cookie"] || "").split(";")[0];
    assert.ok(cookiePair.startsWith("__Host-pc_remote="), `Unexpected cookie: ${cookiePair}`);

    const okProxy = await rawReq(
      "POST",
      "/api/action",
      {
        ...baseHttpsHeaders,
        Cookie: cookiePair,
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
        Origin: "https://home.pocket-cloud.dev",
      },
      JSON.stringify({ test: true })
    );
    assert.equal(okProxy.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "/api/action");
    assert.equal(seen[0].secFetchSite, null, "sec-fetch-site must be stripped before forwarding upstream");
    assert.equal(seen[0].origin, null, "origin must be stripped when stripCrossSite is true");

    // 3. Unauthenticated trust metadata routes return 200 + HSTS on GET and HEAD, while /api/status stays 401
    for (const metaPath of ["/robots.txt", "/favicon.ico", "/.well-known/security.txt"]) {
      const getRes = await rawReq("GET", metaPath, baseHttpsHeaders);
      assert.equal(getRes.status, 200, `Expected 200 on GET ${metaPath}`);
      assert.equal(getRes.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");
      assert.ok(getRes.text.length > 0, `Expected non-empty body on GET ${metaPath}`);

      const headRes = await rawReq("HEAD", metaPath, baseHttpsHeaders);
      assert.equal(headRes.status, 200, `Expected 200 on HEAD ${metaPath}`);
      assert.equal(headRes.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");
      assert.equal(headRes.text, "");
    }
    const secTxt = await rawReq("GET", "/.well-known/security.txt", baseHttpsHeaders);
    assert.ok(secTxt.text.includes("Canonical: https://home.pocket-cloud.dev/.well-known/security.txt"));
    assert.ok(secTxt.text.includes("SECURITY.md"));

    const apiStillLocked = await rawReq("GET", "/api/status", baseHttpsHeaders);
    assert.equal(apiStillLocked.status, 401);

    // 4. GET /_remote/login emits HSTS, Permissions-Policy, and upstream 403 diagnostic copy
    const loginPage = await rawReq("GET", "/_remote/login", baseHttpsHeaders);
    assert.equal(loginPage.status, 200);
    assert.equal(loginPage.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");
    assert.equal(loginPage.headers["permissions-policy"], "camera=(), microphone=(), geolocation=()");
    assert.ok(loginPage.text.includes("cf-mitigated"));
    assert.ok(loginPage.text.includes("Blocked upstream with HTTP 403 before reaching Pocket Cloud"));

    const loginHead = await rawReq("HEAD", "/_remote/login", baseHttpsHeaders);
    assert.equal(loginHead.status, 200);
    assert.equal(loginHead.headers["strict-transport-security"], "max-age=31536000; includeSubDomains");
    assert.equal(loginHead.headers["permissions-policy"], "camera=(), microphone=(), geolocation=()");

    // 5. cloudflare/pocket-cloud-router/worker.js serves /robots.txt and /.well-known/security.txt
    const workerUrl = pathToFileURL(path.resolve(__dirname, "..", "..", "cloudflare", "pocket-cloud-router", "worker.js")).href;
    const mod = await import(workerUrl);
    const workerEnv = { CF_DOMAIN: "pocket-cloud.dev" };

    const wRobots = await mod.handleRequest(new Request("https://pocket-cloud.dev/robots.txt"), workerEnv);
    assert.equal(wRobots.status, 200);
    assert.ok((await wRobots.text()).includes("Allow: /"));
    assert.equal(wRobots.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");

    const wSec = await mod.handleRequest(new Request("https://pocket-cloud.dev/.well-known/security.txt"), workerEnv);
    assert.equal(wSec.status, 200);
    const wSecText = await wSec.text();
    assert.ok(wSecText.includes("Canonical: https://pocket-cloud.dev/.well-known/security.txt"));
    assert.equal(wSec.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");
  } finally {
    await gw.stop();
    await new Promise((r) => upstream.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
