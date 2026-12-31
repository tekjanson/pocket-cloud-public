"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  normalizeApnsDeviceToken,
  buildApnsJwt,
  buildApnsPayload,
  createApnsPushManager,
  MAX_APNS_PAYLOAD_BYTES,
} = require("../../agent/apns-push");
const { createAgyCore } = require("../../agent/agy-core");

function makeTestEcKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  return {
    publicKey,
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}

function b64urlDecode(str) {
  const clean = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(clean + "=".repeat((4 - (clean.length % 4)) % 4), "base64");
}

test("normalizeApnsDeviceToken validates hex tokens and lowercases", () => {
  const valid64 = "AB".repeat(32);
  assert.equal(normalizeApnsDeviceToken(valid64), "ab".repeat(32));
  assert.equal(normalizeApnsDeviceToken("not-a-token"), "");
  assert.equal(normalizeApnsDeviceToken("aa".repeat(10)), "");
});

test("buildApnsJwt signs verifiable ES256 provider JWT with ieee-p1363 signature", () => {
  const { publicKey, privateKeyPem } = makeTestEcKeyPair();
  const jwt = buildApnsJwt({
    keyId: "TESTKEY123",
    teamId: "U899J24PB5",
    privateKeyPem,
    nowSec: 1700000000,
  });
  const parts = jwt.split(".");
  assert.equal(parts.length, 3);
  const header = JSON.parse(b64urlDecode(parts[0]).toString("utf8"));
  const payload = JSON.parse(b64urlDecode(parts[1]).toString("utf8"));
  assert.deepEqual(header, { alg: "ES256", kid: "TESTKEY123" });
  assert.deepEqual(payload, { iss: "U899J24PB5", iat: 1700000000 });

  const ok = crypto.verify(
    "sha256",
    Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    b64urlDecode(parts[2])
  );
  assert.equal(ok, true);
});

test("buildApnsPayload enforces byte limit, interruption levels, categories, and strips secret keys", () => {
  const built = buildApnsPayload({
    title: "Worker Ready: Very Long Title",
    subtitle: "Pocket Call",
    body: "x".repeat(6000),
    priority: 4,
    category: "POCKET_CALL_CALLBACK",
    threadId: "pocket-call",
    pc: {
      app: "pocket-call",
      tab: "call",
      callbackId: "cb_1",
      actionToken: "SHOULD_BE_STRIPPED",
      authorization: "Bearer secret",
    },
  });
  assert.ok(built.byteLength <= MAX_APNS_PAYLOAD_BYTES, `Expected <= ${MAX_APNS_PAYLOAD_BYTES}, got ${built.byteLength}`);
  assert.equal(built.payload.aps["interruption-level"], "time-sensitive");
  assert.equal(built.payload.aps.category, "POCKET_CALL_CALLBACK");
  assert.equal(built.payload.aps["thread-id"], "pocket-call");
  assert.equal(built.payload.pc.callbackId, "cb_1");
  assert.equal("actionToken" in built.payload.pc, false);
  assert.equal("authorization" in built.payload.pc, false);

  const normal = buildApnsPayload({ title: "Done", body: "Finished.", priority: 3 });
  assert.equal(normal.payload.aps["interruption-level"], "active");
});

test("createApnsPushManager caches JWT, upserts rotated tokens, delivers HTTP/2, and prunes 410/BadDeviceToken", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apns-mgr-test-"));
  const { privateKeyPem } = makeTestEcKeyPair();
  let fakeNow = 1700000000 * 1000;
  const requests = [];

  const mockRequest = async (opts) => {
    requests.push(opts);
    const p = opts.headers[":path"];
    if (p.endsWith("2".repeat(64))) {
      return { status: 410, headers: {}, body: JSON.stringify({ reason: "Unregistered" }) };
    }
    if (p.endsWith("3".repeat(64))) {
      return { status: 400, headers: {}, body: JSON.stringify({ reason: "BadDeviceToken" }) };
    }
    return { status: 200, headers: { "apns-id": "apns-ok-1" }, body: "" };
  };

  try {
    const mgr = createApnsPushManager({
      clusterDir: tmpRoot,
      requestImpl: mockRequest,
      nowFn: () => fakeNow,
    });

    assert.equal(mgr.isConfigured(), false);
    const cfgRes = mgr.configure({
      keyId: "APNSKEY001",
      teamId: "U899J24PB5",
      bundleId: "com.swiftirons.pocketcloud",
      keyPem: privateKeyPem,
    });
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.apns.configured, true);
    assert.equal(cfgRes.apns.hasKey, true);

    const tokenA = "a".repeat(64);
    const tokenARotated = "1".repeat(64);
    const tokenGone = "2".repeat(64);
    const tokenBad = "3".repeat(64);

    assert.equal(mgr.registerDevice({ deviceId: "dev-a", token: tokenA, environment: "production", label: "Test iPhone" }).ok, true);
    // Token rotation with same deviceId replaces old token without duplicating
    assert.equal(mgr.registerDevice({ deviceId: "dev-a", token: tokenARotated, environment: "production", label: "Test iPhone" }).deviceCount, 1);
    assert.equal(mgr.registerDevice({ deviceId: "dev-gone", token: tokenGone, environment: "sandbox", label: "Old Phone" }).deviceCount, 2);
    assert.equal(mgr.registerDevice({ deviceId: "dev-bad", token: tokenBad, environment: "production", label: "Debug Phone" }).deviceCount, 3);

    const sendRes = await mgr.sendToAll({
      title: "Hello",
      body: "Testing APNs",
      priority: 4,
      category: "AGY_SESSION",
      collapseId: "agy-1",
      pc: { app: "agy", tab: "agy", sessionId: "s1" },
    });
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.sent, 1);
    assert.equal(sendRes.failed, 2);
    assert.equal(sendRes.pruned, 2);
    assert.equal(mgr.getStatus().deviceCount, 1);

    const badRes = sendRes.results.find((r) => r.deviceId === "dev-bad");
    assert.match(badRes.environmentMismatchHint, /sandbox/);

    const firstJwt = requests[0].headers.authorization;
    // Within 45 minutes JWT is cached identically
    fakeNow += 30 * 60 * 1000;
    await mgr.sendTest({ category: "POCKET_CALL_CALLBACK" });
    assert.equal(requests.at(-1).headers.authorization, firstJwt);

    // Past 45 minutes JWT rotates
    fakeNow += 20 * 60 * 1000;
    await mgr.sendTest({ category: "AGY_SESSION" });
    assert.notEqual(requests.at(-1).headers.authorization, firstJwt);

    // Status redacts raw token
    const status = mgr.getStatus();
    assert.equal("token" in status.devices[0], false);
    assert.equal(status.devices[0].tokenSuffix, tokenARotated.slice(-8));
    assert.equal(mgr.unregisterDevice({ deviceId: "dev-a" }).removed, true);
    assert.equal(mgr.getStatus().deviceCount, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("agyCore fans out to APNs cleanly and delivers POCKET_CALL_CALLBACK and AGY_SESSION categories", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-apns-core-"));
  const { privateKeyPem } = makeTestEcKeyPair();
  const apnsRequests = [];
  const fetchCalls = [];

  const mockFetch = async (url, opts) => {
    fetchCalls.push({ url, opts });
    return { ok: true, status: 200, text: async () => "{}" };
  };
  const mockApns = async (opts) => {
    apnsRequests.push(opts);
    return { status: 200, headers: { "apns-id": "id-1" }, body: "" };
  };

  try {
    const core = createAgyCore({
      clusterDir: tmpRoot,
      homeDir: tmpRoot,
      nodeId: "test-node",
      fetchImpl: mockFetch,
      apnsRequestImpl: mockApns,
    });
    assert.equal(core.configureApns({ keyId: "APNSKEY002", teamId: "U899J24PB5", keyPem: privateKeyPem }).ok, true);
    assert.equal(core.registerApnsDevice({ deviceId: "iphone-1", token: "c".repeat(64), environment: "production" }).ok, true);

    const customRes = await core.sendCustomPush({
      title: "Worker Ready",
      message: "APNs works standalone.",
      app: "pocket-call",
      data: { callbackId: "cb-9", workloadId: "wl-9" },
    });
    assert.equal(customRes.ok, true);
    assert.equal(customRes.apns.sent, 1);
    assert.equal(fetchCalls.length, 0);

    const parsedBody = JSON.parse(apnsRequests[0].body.toString("utf8"));
    assert.equal(parsedBody.aps.category, "POCKET_CALL_CALLBACK");
    assert.equal(parsedBody.pc.callbackId, "cb-9");

    core.updatePushConfig({ enabled: true });
    const testRes = await core.sendTestPush();
    assert.equal(testRes.ok, true);
    assert.equal(testRes.apns.sent, 1);
    assert.equal(fetchCalls.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
