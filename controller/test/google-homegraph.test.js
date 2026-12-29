"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  HOMEGRAPH_SCOPE,
  OAUTH_TOKEN_URL,
  HOMEGRAPH_BASE,
  validateServiceAccountFile,
  createHomeGraphClient,
} = require("../../agent/google-homegraph");

function makeTestKeyPair() {
  return crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

test("google-homegraph validateServiceAccountFile accepts valid SA JSON and rejects invalid files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-hg-val-"));
  const { privateKey } = makeTestKeyPair();

  try {
    const validPath = path.join(tmpDir, "sa-valid.json");
    fs.writeFileSync(
      validPath,
      JSON.stringify({
        type: "service_account",
        project_id: "demo-smarthome-123",
        client_email: "homegraph@example.com",
        private_key: privateKey,
      }),
      "utf8"
    );
    const okRes = validateServiceAccountFile(validPath);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.projectId, "demo-smarthome-123");
    assert.equal(okRes.clientEmail, "homegraph@example.com");
    assert.equal("private_key" in okRes, false);

    const missingPath = path.join(tmpDir, "missing.json");
    assert.equal(validateServiceAccountFile(missingPath).ok, false);

    const badJsonPath = path.join(tmpDir, "bad.json");
    fs.writeFileSync(badJsonPath, "{not-json", "utf8");
    assert.equal(validateServiceAccountFile(badJsonPath).ok, false);

    const incompletePath = path.join(tmpDir, "incomplete.json");
    fs.writeFileSync(incompletePath, JSON.stringify({ project_id: "x", client_email: "no-at-sign" }), "utf8");
    assert.equal(validateServiceAccountFile(incompletePath).ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("google-homegraph client signs RS256 JWT, caches token, calls requestSync & reportState, and surfaces HTTP errors", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-hg-cli-"));
  const { publicKey, privateKey } = makeTestKeyPair();
  const saPath = path.join(tmpDir, "google-homegraph-sa.json");
  const clientEmail = "homegraph-bot@example.com";

  fs.writeFileSync(
    saPath,
    JSON.stringify({
      project_id: "demo-proj-42",
      client_email: clientEmail,
      private_key: privateKey,
    }),
    "utf8"
  );

  const calls = [];
  let tokenExchangeCount = 0;
  let nextHomeGraphStatus = 200;
  let nextHomeGraphBody = {};

  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    if (url === OAUTH_TOKEN_URL) {
      tokenExchangeCount += 1;
      const params = new URLSearchParams(init.body);
      assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const assertion = params.get("assertion");
      const [hB64, pB64, sB64] = assertion.split(".");
      const header = JSON.parse(Buffer.from(hB64, "base64url").toString("utf8"));
      const claims = JSON.parse(Buffer.from(pB64, "base64url").toString("utf8"));
      assert.equal(header.alg, "RS256");
      assert.equal(claims.iss, clientEmail);
      assert.equal(claims.scope, HOMEGRAPH_SCOPE);
      assert.equal(claims.aud, OAUTH_TOKEN_URL);
      assert.ok(claims.exp - claims.iat === 3600);
      const validSig = crypto.verify(
        "RSA-SHA256",
        Buffer.from(`${hB64}.${pB64}`, "utf8"),
        publicKey,
        Buffer.from(sB64, "base64url")
      );
      assert.equal(validSig, true);
      return {
        ok: true,
        status: 200,
        async json() {
          return { access_token: "ya29.mock-homegraph-token", expires_in: 3600 };
        },
      };
    }
    return {
      ok: nextHomeGraphStatus >= 200 && nextHomeGraphStatus < 300,
      status: nextHomeGraphStatus,
      async json() {
        return nextHomeGraphBody;
      },
    };
  };

  try {
    const client = createHomeGraphClient({
      clusterDir: tmpDir,
      fetchImpl: mockFetch,
    });

    const st = client.getConfigStatus();
    assert.equal(st.configured, true);
    assert.equal(st.projectId, "demo-proj-42");
    assert.equal(st.clientEmail, clientEmail);

    const syncRes = await client.requestSync({ agentUserId: "pocket-cloud-home-123", async: true });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.status, 200);
    assert.equal(tokenExchangeCount, 1);

    const syncCall = calls.find((c) => c.url === `${HOMEGRAPH_BASE}/devices:requestSync`);
    assert.ok(syncCall);
    assert.equal(syncCall.init.headers.Authorization, "Bearer ya29.mock-homegraph-token");
    assert.deepStrictEqual(JSON.parse(syncCall.init.body), {
      agentUserId: "pocket-cloud-home-123",
      async: true,
    });

    const reportRes = await client.reportState({
      agentUserId: "pocket-cloud-home-123",
      requestId: "req-state-1",
      states: { "pc-light:diaper_light": { online: true, on: true, brightness: 80 } },
    });
    assert.equal(reportRes.ok, true);
    assert.equal(tokenExchangeCount, 1, "access token should be cached across calls");

    const repCall = calls.find((c) => c.url === `${HOMEGRAPH_BASE}/devices:reportStateAndNotification`);
    assert.ok(repCall);
    assert.deepStrictEqual(JSON.parse(repCall.init.body), {
      requestId: "req-state-1",
      agentUserId: "pocket-cloud-home-123",
      payload: {
        devices: {
          states: { "pc-light:diaper_light": { online: true, on: true, brightness: 80 } },
        },
      },
    });

    nextHomeGraphStatus = 404;
    nextHomeGraphBody = { error: { message: "Requested entity was not found." } };
    const err404 = await client.requestSync({ agentUserId: "pocket-cloud-home-123" });
    assert.equal(err404.ok, false);
    assert.equal(err404.status, 404);
    assert.ok(err404.error.includes("Requested entity was not found."));

    nextHomeGraphStatus = 403;
    nextHomeGraphBody = { error: { message: "HomeGraph API has not been used in project" } };
    const err403 = await client.reportState({ agentUserId: "pocket-cloud-home-123", states: {} });
    assert.equal(err403.ok, false);
    assert.equal(err403.status, 403);
    assert.ok(err403.error.includes("403"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
