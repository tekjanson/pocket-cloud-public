"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { getPaths, reuseTotpFromFile } = require("../lib/remote");
const { createRemoteAuth } = require("../../agent/remote-auth");

test("remote.getPaths honors CLUSTER_DIR and CLOUDFLARED_DIR overrides", () => {
  const prevCluster = process.env.CLUSTER_DIR;
  const prevCf = process.env.CLOUDFLARED_DIR;
  try {
    process.env.CLUSTER_DIR = "/tmp/pc-work-test";
    process.env.CLOUDFLARED_DIR = "/tmp/pc-cf-test";
    const p = getPaths();
    assert.equal(p.clusterDir, path.resolve("/tmp/pc-work-test"));
    assert.equal(p.remoteAuthPath, path.join(path.resolve("/tmp/pc-work-test"), "remote-auth.json"));
    assert.equal(p.cloudflaredTokenPath, path.join(path.resolve("/tmp/pc-cf-test"), "token"));
  } finally {
    if (prevCluster === undefined) delete process.env.CLUSTER_DIR;
    else process.env.CLUSTER_DIR = prevCluster;
    if (prevCf === undefined) delete process.env.CLOUDFLARED_DIR;
    else process.env.CLOUDFLARED_DIR = prevCf;
  }
});

test("reuseTotpFromFile copies verified TOTP secret across isolated profiles with distinct passphrases", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-remote-prof-"));
  const homeDir = path.join(tmpRoot, "home");
  const workDir = path.join(tmpRoot, "work");
  try {
    const homeAuth = createRemoteAuth({ clusterDir: homeDir });
    await homeAuth.setPassphrase("home-strong-passphrase-123456");
    homeAuth.setHandle("home");
    const secret = homeAuth.generateTotpSecret();
    homeAuth.enableTotp(secret);

    const workAuth = createRemoteAuth({ clusterDir: workDir });
    await workAuth.setPassphrase("work-distinct-passphrase-987654");
    workAuth.setHandle("work");
    const st = reuseTotpFromFile(workAuth, path.join(homeDir, "remote-auth.json"));
    assert.equal(st.totpEnabled, true);
    assert.equal(st.handle, "work");

    assert.equal(await workAuth.verifyPassphrase("work-distinct-passphrase-987654"), true);
    assert.equal(await workAuth.verifyPassphrase("home-strong-passphrase-123456"), false);

    // Same TOTP secret -> identical verification on both profiles
    const homeJson = JSON.parse(fs.readFileSync(path.join(homeDir, "remote-auth.json"), "utf8"));
    const workJson = JSON.parse(fs.readFileSync(path.join(workDir, "remote-auth.json"), "utf8"));
    assert.equal(workJson.totp.secretBase32, homeJson.totp.secretBase32);
    assert.notEqual(workJson.cookieSecret, homeJson.cookieSecret);
    assert.notEqual(workJson.sessionEpoch, homeJson.sessionEpoch);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
