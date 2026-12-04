"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("os");
const path = require("path");

const {
  ENC_PREFIX,
  isEncrypted,
  encryptCell,
  decryptCell,
  generateVaultPassphrase,
  keyFingerprint,
  redactSecrets,
  createVaultClient,
} = require("../index");

async function webCryptoDeriveKey(password, sheetId) {
  const enc = new TextEncoder();
  const mat = await crypto.webcrypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.webcrypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: enc.encode(`waymark-sheet-${sheetId}`),
      iterations: 100000,
      hash: "SHA-256",
    },
    mat,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function webCryptoEncrypt(password, sheetId, plaintext) {
  const key = await webCryptoDeriveKey(password, sheetId);
  const iv = crypto.webcrypto.getRandomValues(new Uint8Array(12));
  const buf = await crypto.webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  const combined = new Uint8Array(12 + buf.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(buf), 12);
  return ENC_PREFIX + Buffer.from(combined).toString("base64");
}

async function webCryptoDecrypt(password, sheetId, encoded) {
  const key = await webCryptoDeriveKey(password, sheetId);
  const raw = new Uint8Array(Buffer.from(encoded.slice(ENC_PREFIX.length), "base64"));
  const iv = raw.slice(0, 12);
  const cipher = raw.slice(12);
  const plainBuf = await crypto.webcrypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
  return new TextDecoder().decode(plainBuf);
}

describe("shared/vault crypto parity with Waymark", () => {
  it("encrypts and decrypts compatibly with Web Crypto PBKDF2 + AES-256-GCM", async () => {
    const pass = "SuperSecretVaultKey-2026!";
    const sheetId = "1AbCDefGhIJkLmNoPqRsTuVwXyZ";
    const secret = "N3tfl1x!P@ssword#99";

    // Node -> Web Crypto
    const nodeEnc = encryptCell(pass, sheetId, secret);
    assert.equal(isEncrypted(nodeEnc), true);
    const webDec = await webCryptoDecrypt(pass, sheetId, nodeEnc);
    assert.equal(webDec, secret);

    // Web Crypto -> Node
    const webEnc = await webCryptoEncrypt(pass, sheetId, secret);
    const nodeDec = decryptCell(pass, sheetId, webEnc);
    assert.equal(nodeDec, secret);

    // Wrong key returns null
    assert.equal(decryptCell("wrong-key", sheetId, nodeEnc), null);
    assert.equal(decryptCell(pass, "different-sheet", nodeEnc), null);
  });

  it("generates passphrases, fingerprints, and redacts secrets cleanly", () => {
    const k = generateVaultPassphrase();
    assert.ok(k.length >= 30);
    const fp = keyFingerprint(k);
    assert.equal(fp.length, 12);
    const scrubbed = redactSecrets(`User login failed for ${k} with pass=mySecret!`, [k, "mySecret!"]);
    assert.equal(scrubbed.includes(k), false);
    assert.equal(scrubbed.includes("mySecret!"), false);
  });
});

describe("shared/vault client", () => {
  it("keeps metadata LLM-safe, resolves secrets in memory, and encrypts plaintext passwords", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-vault-"));
    const sheetId = "sheet-test-123";
    const pass = "TestVaultPassphrase123";
    const secretPw = "MyActualNetflixPass!";
    const secretUser = "user@example.com";

    const rowsState = [
      ["Site", "Username", "Password", "URL", "Category", "Notes"],
      ["Netflix", secretUser, encryptCell(pass, sheetId, secretPw), "https://www.netflix.com", "Streaming", "service=netflix"],
      ["YouTube", "ytuser@example.com", "PlaintextTempPass!", "https://www.youtube.com", "Streaming", "service=youtube"],
    ];

    const updates = [];
    const mockSheets = {
      hasServiceAccount: () => true,
      async getValues() {
        return rowsState.map((r) => [...r]);
      },
      async updateRange(_sid, range, vals) {
        updates.push({ range, vals });
        const rowNum = parseInt(range.replace(/^[A-Z]+/, ""), 10);
        rowsState[rowNum - 1][2] = vals[0][0];
        return { updatedCells: 1 };
      },
    };

    const vault = createVaultClient({
      clusterDir: tmpDir,
      sheetsClient: mockSheets,
    });
    vault.saveConfig({ sheetId, sheetUrl: "http://localhost:3000/#sheet=sheet-test-123" });
    vault.writeLocalKey(pass);

    // Metadata must NEVER expose username, password, or passphrase
    const meta = await vault.getMetadataStatus();
    const metaJson = JSON.stringify(meta);
    assert.equal(meta.configured, true);
    assert.equal(meta.keyPresent, true);
    assert.equal(meta.entries.length, 2);
    assert.equal(meta.entries[0].passwordEncrypted, true);
    assert.equal(meta.entries[0].canDecrypt, true);
    assert.equal(meta.entries[1].passwordEncrypted, false);
    assert.equal(metaJson.includes(secretPw), false);
    assert.equal(metaJson.includes(secretUser), false);
    assert.equal(metaJson.includes(pass), false);
    assert.equal(metaJson.includes("PlaintextTempPass!"), false);

    // Runtime secret resolution
    const nf = await vault.resolveSecret("netflix");
    assert.equal(nf.username, secretUser);
    assert.equal(nf.password, secretPw);

    // Encrypt plaintext password in-place
    const encRes = await vault.encryptPlaintextPasswords();
    assert.equal(encRes.encryptedCount, 1);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].range, "C3");
    assert.ok(isEncrypted(rowsState[2][2]));
    const yt = await vault.resolveSecret("youtube");
    assert.equal(yt.password, "PlaintextTempPass!");
  });
});
