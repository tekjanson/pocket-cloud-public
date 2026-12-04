"use strict";

const assert = require("assert");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { ensureClusterCa, issueServerCert, buildAppleMobileConfig } = require("../lib/tls");

function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-tls-test-"));
  try {
    const ca = ensureClusterCa({ tlsDir: tmpDir });
    assert.strictEqual(ca.created, true);
    assert(fs.existsSync(ca.caKeyPath));
    assert(fs.existsSync(ca.caCertPath));

    const caText = execFileSync("openssl", ["x509", "-in", ca.caCertPath, "-noout", "-text"], { encoding: "utf8" });
    assert(caText.includes("CA:TRUE"), "Root CA must have CA:TRUE");
    assert(caText.includes("Certificate Sign"), "Root CA must have Certificate Sign usage");

    const leaf = issueServerCert({ tlsDir: tmpDir, extraSans: ["192.0.2.26"], days: 365 });
    assert.strictEqual(leaf.issued, true);
    assert(leaf.sans.dns.includes("pocket-cloud.local"));
    assert(leaf.sans.ips.includes("192.0.2.26"));

    const leafText = execFileSync("openssl", ["x509", "-in", leaf.serverCertPath, "-noout", "-text"], { encoding: "utf8" });
    assert(leafText.includes("CA:FALSE"), "Leaf cert must have CA:FALSE");
    assert(leafText.includes("TLS Web Server Authentication"), "Leaf cert must have serverAuth EKU");
    assert(leafText.includes("pocket-cloud.local"), "Leaf cert must include pocket-cloud.local SAN");
    assert(leafText.includes("192.0.2.26"), "Leaf cert must include 192.0.2.26 SAN");

    const verifyOut = execFileSync(
      "openssl",
      ["verify", "-CAfile", ca.caCertPath, leaf.serverCertPath],
      { encoding: "utf8" }
    );
    assert(verifyOut.includes("OK"), `Expected openssl verify OK, got: ${verifyOut}`);

    const mc = buildAppleMobileConfig(fs.readFileSync(ca.caCertPath, "utf8"));
    assert(mc.includes("com.apple.security.root"));
    assert(mc.includes("Pocket Cloud Local Root CA"));
    assert(mc.includes("<data>"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log("tls.test.js: all assertions passed");
}

run();
