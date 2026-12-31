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
  startIntakeServer,
  LPASS_FIELD_SEP,
  matchesFolder,
  parseLpassListOutput,
  createLastPassClient,
  inferServiceId,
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

  it("ensures placeholder entries idempotently without writing passwords", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-vault-ensure-"));
    const sheetId = "sheet-ensure-123";
    const pass = "TestVaultPassphrase123";

    const rowsState = [
      ["Site", "Username", "Password", "URL", "Category", "Notes"],
      ["Netflix", "user@example.com", encryptCell(pass, sheetId, "Secret1!"), "https://www.netflix.com", "Streaming", "service=netflix"],
    ];

    const updates = [];
    const mockSheets = {
      hasServiceAccount: () => true,
      async getValues() {
        return rowsState.map((r) => [...r]);
      },
      async updateRange(_sid, range, vals) {
        updates.push({ range, vals });
        const m = range.match(/^[A-Z]+(\d+):/);
        const rowNum = m ? parseInt(m[1], 10) : parseInt(range.replace(/^[A-Z]+/, ""), 10);
        rowsState[rowNum - 1] = [...vals[0]];
        return { updatedCells: vals[0].length };
      },
    };

    const vault = createVaultClient({
      clusterDir: tmpDir,
      sheetsClient: mockSheets,
    });
    vault.saveConfig({ sheetId, sheetUrl: "https://example.com/waymark/#/sheet/sheet-ensure-123" });
    vault.writeLocalKey(pass);

    const created = await vault.ensureEntry({
      site: "gpu-host-1 sudo",
      serviceId: "gpu-host-sudo",
      username: "admin",
      url: "ssh://gpu-host-1",
      category: "Cluster",
      notes: "Linux sudo credential",
    });

    assert.equal(created.created, true);
    assert.equal(created.rowNumber, 3);
    assert.equal(created.serviceId, "gpu-host-sudo");
    assert.equal(created.hasUsername, true);
    assert.equal(created.hasPassword, false);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].range, "A3:F3");
    assert.deepEqual(rowsState[2], [
      "gpu-host-1 sudo",
      "admin",
      "",
      "ssh://gpu-host-1",
      "Cluster",
      "service=gpu-host-sudo; Linux sudo credential",
    ]);

    // Second call with same serviceId must be idempotent and perform no write
    const existing = await vault.ensureEntry({
      site: "gpu-host-1 sudo",
      serviceId: "gpu-host-sudo",
      username: "admin",
    });
    assert.equal(existing.created, false);
    assert.equal(existing.rowNumber, 3);
    assert.equal(existing.hasPassword, false);
    assert.equal(updates.length, 1);

    // Metadata remains safe
    const meta = await vault.getMetadataStatus();
    assert.equal(meta.entries.length, 2);
    assert.equal(meta.entries[1].serviceId, "gpu-host-sudo");
    assert.equal(meta.entries[1].hasPassword, false);
    assert.equal(JSON.stringify(meta).includes(pass), false);
    assert.equal(JSON.stringify(meta).includes("Secret1!"), false);
  });

  it("encrypts passwords in memory via setSecretEntry for existing and new rows", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-vault-set-"));
    const sheetId = "sheet-set-123";
    const pass = "TestVaultPassphrase123";

    const rowsState = [
      ["Site", "Username", "Password", "URL", "Category", "Notes"],
      ["gpu-host-1 sudo", "admin", "", "ssh://gpu-host-1", "Cluster", "service=gpu-host-sudo"],
    ];

    const updates = [];
    const mockSheets = {
      hasServiceAccount: () => true,
      async getValues() {
        return rowsState.map((r) => [...r]);
      },
      async updateRange(_sid, range, vals) {
        updates.push({ range, vals });
        if (/^[A-Z]+\d+:[A-Z]+\d+$/.test(range)) {
          const rowNum = parseInt(range.match(/^[A-Z]+(\d+):/)[1], 10);
          rowsState[rowNum - 1] = [...vals[0]];
        } else {
          const colLetter = range.match(/^([A-Z]+)\d+$/)[1];
          const rowNum = parseInt(range.match(/^[A-Z]+(\d+)$/)[1], 10);
          const colIdx = colLetter.charCodeAt(0) - 65;
          rowsState[rowNum - 1][colIdx] = vals[0][0];
        }
        return { updatedCells: vals[0].length };
      },
    };

    const vault = createVaultClient({ clusterDir: tmpDir, sheetsClient: mockSheets });
    vault.saveConfig({ sheetId, sheetUrl: "https://example.com/waymark/#/sheet/sheet-set-123" });
    vault.writeLocalKey(pass);

    const updated = await vault.setSecretEntry({
      site: "gpu-host-1 sudo",
      serviceId: "gpu-host-sudo",
      password: "MyTestHostPassword!42",
    });
    assert.equal(updated.created, false);
    assert.equal(updated.rowNumber, 2);
    assert.equal(updated.encrypted, true);
    assert.equal(JSON.stringify(updates).includes("MyTestHostPassword!42"), false);
    assert.equal(isEncrypted(rowsState[1][2]), true);
    assert.equal((await vault.resolveSecret("gpu-host-sudo")).password, "MyTestHostPassword!42");

    const inserted = await vault.setSecretEntry({
      site: "GitHub Token",
      serviceId: "github-pat",
      username: "admin",
      password: "ghp_secretValue999",
      url: "https://github.com",
      category: "Dev",
      notes: "Personal token",
    });
    assert.equal(inserted.created, true);
    assert.equal(inserted.rowNumber, 3);
    assert.equal(inserted.encrypted, true);
    assert.equal(JSON.stringify(updates).includes("ghp_secretValue999"), false);
    assert.equal(isEncrypted(rowsState[2][2]), true);
    assert.equal((await vault.resolveSecret("github-pat")).password, "ghp_secretValue999");
  });
});

describe("shared/vault one-time secret drop server", () => {
  it("serves air-gapped UI, accepts one encrypted submission, rejects invalid tokens, and closes cleanly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-vault-drop-"));
    const sheetId = "sheet-drop-123";
    const pass = "TestVaultPassphrase123";
    const rowsState = [
      ["Site", "Username", "Password", "URL", "Category", "Notes"],
      ["gpu-host-1 sudo", "admin", "", "ssh://gpu-host-1", "Cluster", "service=gpu-host-sudo"],
    ];
    const updates = [];
    const mockSheets = {
      hasServiceAccount: () => true,
      async getValues() {
        return rowsState.map((r) => [...r]);
      },
      async updateRange(_sid, range, vals) {
        updates.push({ range, vals });
        const colLetter = range.match(/^([A-Z]+)\d+$/)[1];
        const rowNum = parseInt(range.match(/^[A-Z]+(\d+)$/)[1], 10);
        const colIdx = colLetter.charCodeAt(0) - 65;
        rowsState[rowNum - 1][colIdx] = vals[0][0];
        return { updatedCells: vals[0].length };
      },
    };

    const vault = createVaultClient({ clusterDir: tmpDir, sheetsClient: mockSheets });
    vault.saveConfig({ sheetId, sheetUrl: "https://example.com/waymark/#/sheet/sheet-drop-123" });
    vault.writeLocalKey(pass);

    const intake = await startIntakeServer({
      vault,
      site: "gpu-host-1 sudo",
      serviceId: "gpu-host-sudo",
      username: "admin",
      url: "ssh://gpu-host-1",
      category: "Cluster",
      reason: "Test GPU upgrade",
      host: "127.0.0.1",
      port: 0,
      ttlMs: 30000,
      stateFilePath: null,
    });

    try {
      const badRes = await fetch(`http://127.0.0.1:${intake.port}/drop/wrong-token`);
      assert.equal(badRes.status, 404);

      const pageRes = await fetch(intake.localUrl);
      assert.equal(pageRes.status, 200);
      assert.equal(pageRes.headers.get("cache-control"), "no-store");
      const html = await pageRes.text();
      assert.equal(html.includes("<h1 id=\"drop-heading\">Pocket Cloud Secret Drop</h1>"), true);
      assert.equal(html.includes("../shared-ui/tokens.css"), true);
      assert.equal(html.includes("../assets/styles.css"), true);
      assert.equal(html.includes("../assets/app.js"), true);

      const cssRes = await fetch(`http://127.0.0.1:${intake.port}/shared-ui/tokens.css`);
      assert.equal(cssRes.status, 200);
      const appCssRes = await fetch(`http://127.0.0.1:${intake.port}/assets/styles.css`);
      assert.equal(appCssRes.status, 200);
      const appJsRes = await fetch(`http://127.0.0.1:${intake.port}/assets/app.js`);
      assert.equal(appJsRes.status, 200);

      const metaRes = await fetch(`http://127.0.0.1:${intake.port}/api/drop/${intake.token}/meta`);
      assert.equal(metaRes.status, 200);
      const metaJson = await metaRes.json();
      assert.equal(metaJson.ok, true);
      assert.equal(metaJson.site, "gpu-host-1 sudo");
      assert.equal(metaJson.serviceId, "gpu-host-sudo");
      assert.equal(metaJson.reason, "Test GPU upgrade");

      const postRes = await fetch(`http://127.0.0.1:${intake.port}/api/drop/${intake.token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "DropSecret!Password" }),
      });
      assert.equal(postRes.status, 200);
      const postJson = await postRes.json();
      assert.equal(postJson.ok, true);
      assert.equal(postJson.encrypted, true);
      assert.equal(postJson.rowNumber, 2);

      const completed = await intake.waitForCompletion();
      assert.equal(completed.rowNumber, 2);
      assert.equal(JSON.stringify(updates).includes("DropSecret!Password"), false);
      assert.equal(isEncrypted(rowsState[1][2]), true);
      assert.equal((await vault.resolveSecret("gpu-host-sudo")).password, "DropSecret!Password");
    } finally {
      await intake.close().catch(() => {});
    }
  });
});

describe("shared/vault LastPass CLI client & multi-provider vault", () => {
  it("matches folders safely and parses lpass ls output without leaking credentials", () => {
    assert.equal(matchesFolder("PocketCloud", ""), true);
    assert.equal(matchesFolder("PocketCloud", "pocketcloud"), true);
    assert.equal(matchesFolder("PocketCloud/Streaming", "PocketCloud"), true);
    assert.equal(matchesFolder("PocketCloudExtra", "PocketCloud"), false);
    assert.equal(matchesFolder("Personal", "PocketCloud"), false);
    assert.equal(matchesFolder("", "PocketCloud"), false);

    const lsOut = [
      ["101", "Netflix", "", "PocketCloud/Streaming", "https://www.netflix.com", "secret-user@example.com"].join(LPASS_FIELD_SEP),
      ["102", "Personal Bank", "", "Finance", "https://bank.example.com", "bank-user"].join(LPASS_FIELD_SEP),
      ["103", "Home Router", "Shared-Home", "Infra", "http://192.0.2.1", ""].join(LPASS_FIELD_SEP),
    ].join("\n");

    const scoped = parseLpassListOutput(lsOut, { inferServiceId, folder: "PocketCloud" });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, "101");
    assert.equal(scoped[0].site, "Netflix");
    assert.equal(scoped[0].serviceId, "netflix");
    assert.equal(scoped[0].hasUsername, true);
    assert.equal(scoped[0].source, "lastpass");
    assert.equal(JSON.stringify(scoped).includes("secret-user@example.com"), false);
    assert.equal(JSON.stringify(scoped).includes("bank-user"), false);

    const all = parseLpassListOutput(lsOut, { inferServiceId });
    assert.equal(all.length, 3);
    assert.equal(all[2].category, "Shared-Home/Infra");
    assert.equal(all[2].hasUsername, false);
  });

  it("enforces LPASS_DISABLE_PINENTRY=1, folder scope, and zero-secret status on createLastPassClient", async () => {
    const calls = [];
    const tmpBin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pc-lpass-bin-")), "lpass");
    fs.writeFileSync(tmpBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const lsOut = [
      ["2001", "Disney+", "", "PocketCloud/Streaming", "https://www.disneyplus.com", "lp-user@example.com"].join(LPASS_FIELD_SEP),
      ["2002", "Personal Gmail", "", "Personal", "https://mail.google.com", "personal@example.com"].join(LPASS_FIELD_SEP),
    ].join("\n");

    let loggedIn = true;
    const mockExec = async (bin, args, opts) => {
      calls.push({ bin, args, envPinentry: opts.env.LPASS_DISABLE_PINENTRY });
      if (args[0] === "--version") {
        return { ok: true, exitCode: 0, stdout: "LastPass CLI v1.6.1\n", stderr: "" };
      }
      if (args[0] === "status") {
        return loggedIn
          ? { ok: true, exitCode: 0, stdout: "", stderr: "" }
          : { ok: false, exitCode: 1, stdout: "", stderr: "Not logged in.\n" };
      }
      if (args[0] === "ls") {
        return { ok: true, exitCode: 0, stdout: lsOut, stderr: "" };
      }
      if (args[0] === "show") {
        assert.equal(args[args.length - 2], "--");
        assert.equal(args[args.length - 1], "2001");
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify([
            {
              id: "2001",
              name: "Disney+",
              username: "lp-user@example.com",
              password: "SuperLastPassPassword!99",
              url: "https://www.disneyplus.com",
              group: "PocketCloud/Streaming",
              note: "Family plan",
            },
          ]),
          stderr: "",
        };
      }
      return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const lp = createLastPassClient({
      binary: tmpBin,
      folder: "PocketCloud",
      sync: "auto",
      execFileFn: mockExec,
      inferServiceId,
    });

    const st = await lp.getStatus();
    assert.equal(st.installed, true);
    assert.equal(st.loggedIn, true);
    assert.equal(st.version, "1.6.1");
    assert.equal(JSON.stringify(st).includes("example.com"), false);
    assert.ok(calls.every((c) => c.envPinentry === "1"));

    const entries = await lp.listEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].serviceId, "disney");
    assert.equal(JSON.stringify(entries).includes("lp-user@example.com"), false);
    assert.equal(JSON.stringify(entries).includes("SuperLastPassPassword!99"), false);

    const secret = await lp.resolveSecret("disney");
    assert.equal(secret.username, "lp-user@example.com");
    assert.equal(secret.password, "SuperLastPassPassword!99");
    assert.equal(secret.source, "lastpass");

    await assert.rejects(
      () => lp.resolveSecret("Personal Gmail"),
      (err) => err.statusCode === 404 && /PocketCloud/.test(err.message)
    );

    loggedIn = false;
    const stOut = await lp.getStatus();
    assert.equal(stOut.loggedIn, false);
    await assert.rejects(() => lp.listEntries(), (err) => err.statusCode === 401);

    const missingLp = createLastPassClient({
      binary: path.join(tmpBin, "nonexistent"),
      execFileFn: mockExec,
    });
    const stMissing = await missingLp.getStatus();
    assert.equal(stMissing.installed, false);
    assert.equal(stMissing.loggedIn, false);
  });

  it("supports disabled-by-default, fallback, priority, lastpass-only, and --source overrides in createVaultClient", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-vault-lp-"));
    const sheetId = "sheet-multi-123";
    const pass = "TestVaultPassphrase123";
    const rowsState = [
      ["Site", "Username", "Password", "URL", "Category", "Notes"],
      ["Netflix", "wm-nf@example.com", encryptCell(pass, sheetId, "WaymarkNfPass!"), "https://netflix.com", "Streaming", "service=netflix"],
    ];

    const mockSheets = {
      hasServiceAccount: () => true,
      async getValues() {
        return rowsState.map((r) => [...r]);
      },
      async updateRange() {
        return { updatedCells: 1 };
      },
    };

    let lpCalls = 0;
    const lpSecrets = {
      netflix: {
        id: "3001",
        site: "Netflix",
        serviceId: "netflix",
        username: "lp-nf@example.com",
        password: "LastPassNfPassword!",
        url: "https://netflix.com",
        category: "PocketCloud",
        notes: "",
        source: "lastpass",
      },
      github: {
        id: "3002",
        site: "GitHub PAT",
        serviceId: null,
        username: "admin",
        password: "ghp_lastpass_token_123",
        url: "https://github.com",
        category: "PocketCloud",
        notes: "",
        source: "lastpass",
      },
    };

    const mockLp = {
      async getStatus() {
        lpCalls += 1;
        return { installed: true, binaryPath: "/tmp/test-home/.local/bin/lpass", version: "v1.6.1", loggedIn: true, error: null };
      },
      async listEntries() {
        lpCalls += 1;
        return Object.values(lpSecrets).map((s) => ({
          id: s.id,
          rowNumber: null,
          site: s.site,
          serviceId: s.serviceId,
          category: s.category,
          url: s.url,
          hasUsername: true,
          hasPassword: true,
          usernameEncrypted: true,
          passwordEncrypted: true,
          canDecrypt: true,
          source: "lastpass",
        }));
      },
      async resolveSecret(q) {
        lpCalls += 1;
        const key = String(q).toLowerCase();
        const found = Object.values(lpSecrets).find(
          (s) => (s.serviceId && s.serviceId === key) || s.site.toLowerCase().includes(key)
        );
        if (!found) {
          throw Object.assign(new Error(`Not found in LP: ${q}`), { statusCode: 404 });
        }
        return found;
      },
    };

    const vault = createVaultClient({
      clusterDir: tmpDir,
      sheetsClient: mockSheets,
      lastpassClient: mockLp,
    });
    vault.saveConfig({ sheetId, sheetUrl: "https://example.com/waymark/#/sheet/sheet-multi-123" });
    vault.writeLocalKey(pass);

    // Disabled by default: LastPass resolveSecret/listEntries should NOT be called
    const metaDefault = await vault.getMetadataStatus();
    assert.deepEqual(metaDefault.providers, ["waymark"]);
    assert.equal(metaDefault.lastpass.enabled, false);
    assert.equal(metaDefault.entries.length, 1);
    assert.equal(metaDefault.entries[0].source, "waymark");
    assert.equal((await vault.resolveSecret("netflix")).password, "WaymarkNfPass!");
    await assert.rejects(() => vault.resolveSecret("GitHub PAT"), (e) => e.statusCode === 404);

    // Enable as fallback (waymark -> lastpass)
    const savedFallback = vault.saveLastPassConfig({ enabled: true, folder: "PocketCloud", priority: "fallback" });
    assert.deepEqual(savedFallback.providers, ["waymark", "lastpass"]);
    assert.equal(savedFallback.sheetId, sheetId);

    const metaBoth = await vault.getMetadataStatus();
    assert.deepEqual(metaBoth.providers, ["waymark", "lastpass"]);
    assert.equal(metaBoth.entries.length, 3);
    assert.equal(JSON.stringify(metaBoth).includes("LastPassNfPassword!"), false);
    assert.equal(JSON.stringify(metaBoth).includes("ghp_lastpass_token_123"), false);
    assert.equal(JSON.stringify(metaBoth).includes("lp-nf@example.com"), false);

    assert.equal((await vault.resolveSecret("netflix")).source, "waymark");
    const gh = await vault.resolveSecret("GitHub PAT");
    assert.equal(gh.source, "lastpass");
    assert.equal(gh.password, "ghp_lastpass_token_123");

    // Explicit --source override
    assert.equal((await vault.resolveSecret("netflix", { source: "lastpass" })).password, "LastPassNfPassword!");
    assert.equal((await vault.resolveSecret("netflix", { source: "waymark" })).password, "WaymarkNfPass!");

    // Priority: first (lastpass -> waymark)
    vault.saveLastPassConfig({ enabled: true, folder: "PocketCloud", priority: "first" });
    assert.equal((await vault.resolveSecret("netflix")).source, "lastpass");

    // Disable preserves Waymark config
    const disabledCfg = vault.saveLastPassConfig({ enabled: false });
    assert.deepEqual(disabledCfg.providers, ["waymark"]);
    assert.equal(disabledCfg.sheetId, sheetId);
    assert.ok(lpCalls > 0);

    // LastPass-only mode without Waymark sheetId
    const tmpLpOnly = fs.mkdtempSync(path.join(os.tmpdir(), "pc-vault-lponly-"));
    const lpOnlyVault = createVaultClient({
      clusterDir: tmpLpOnly,
      sheetsClient: { hasServiceAccount: () => false },
      lastpassClient: mockLp,
    });
    const lpOnlyCfg = lpOnlyVault.saveLastPassConfig({ enabled: true, folder: "PocketCloud", only: true });
    assert.deepEqual(lpOnlyCfg.providers, ["lastpass"]);
    const lpOnlyMeta = await lpOnlyVault.getMetadataStatus();
    assert.equal(lpOnlyMeta.configured, true);
    assert.equal(lpOnlyMeta.entries.length, 2);
    assert.equal((await lpOnlyVault.resolveSecret("GitHub PAT")).password, "ghp_lastpass_token_123");
  });

  it("supports searchEntries, ambiguity rejection, and blind stdin-only upsertEntry on createLastPassClient", async () => {
    const tmpBin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pc-lpass-rw-")), "lpass");
    fs.writeFileSync(tmpBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const store = [
      { id: "9001", name: "reddit.com", group: "", url: "https://reddit.com", username: "user-a", password: "SecretA!", note: "note-a" },
      { id: "9002", name: "reddit.com", group: "Social", url: "https://reddit.com", username: "user-b", password: "SecretB!", note: "note-b" },
      { id: "9003", name: "Discord", group: "Social", url: "https://discord.com", username: "disc-u", password: "SecretDisc!", note: "private note" },
    ];

    const spawnCalls = [];
    const buildLs = () =>
      store
        .map((e) => [e.id, e.name, "", e.group, e.url, e.username].join(LPASS_FIELD_SEP))
        .join("\n");

    const lp = createLastPassClient({
      binary: tmpBin,
      sync: "auto",
      inferServiceId,
      execFileFn: async (_bin, args) => {
        if (args[0] === "--version") return { ok: true, exitCode: 0, stdout: "LastPass CLI v1.6.2\n", stderr: "" };
        if (args[0] === "status") return { ok: true, exitCode: 0, stdout: "", stderr: "" };
        if (args[0] === "ls") return { ok: true, exitCode: 0, stdout: buildLs(), stderr: "" };
        if (args[0] === "show") {
          const targetId = args[args.length - 1];
          const found = store.find((s) => s.id === targetId);
          return found
            ? { ok: true, exitCode: 0, stdout: JSON.stringify([found]), stderr: "" }
            : { ok: false, exitCode: 1, stdout: "", stderr: "not found" };
        }
        return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
      },
      spawnFn: async (_bin, args, opts, stdinData) => {
        spawnCalls.push({ args, stdinData, pinentry: opts.env.LPASS_DISABLE_PINENTRY });
        if (args[0] === "add") {
          const fullName = args[args.length - 1];
          const slash = fullName.indexOf("/");
          const group = slash > 0 ? fullName.slice(0, slash) : "";
          const name = slash > 0 ? fullName.slice(slash + 1) : fullName;
          store.push({ id: "9004", name, group, url: "https://bsky.app", username: "new", password: "pw", note: "" });
          return { ok: true, exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "edit") {
          return { ok: true, exitCode: 0, stdout: "", stderr: "" };
        }
        return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });

    const found = await lp.searchEntries({ query: "reddit" });
    assert.equal(found.length, 2);
    assert.equal(JSON.stringify(found).includes("user-a"), false);
    assert.equal(JSON.stringify(found).includes("user-b"), false);

    // Ambiguous match must throw 409 without leaking usernames or passwords
    await assert.rejects(
      () => lp.resolveEntryMetadata("reddit.com"),
      (err) =>
        err.statusCode === 409 &&
        err.candidates.length === 2 &&
        !JSON.stringify(err.candidates).includes("user-a") &&
        !err.message.includes("SecretA!")
    );

    // Disambiguate by exact ID or folder/name
    assert.equal((await lp.resolveEntryMetadata("9002")).category, "Social");
    assert.equal((await lp.resolveEntryMetadata("Social/reddit.com")).id, "9002");

    // Blind create sends password ONLY via stdin, never in argv or return
    const created = await lp.upsertEntry({
      name: "Bluesky API",
      folder: "Social",
      username: "brand.bsky.social",
      password: "SuperBlindBskyPassword!1",
      url: "https://bsky.app",
      notes: "service=blog-bluesky-api",
    });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);
    assert.equal(created.id, "9004");
    assert.equal(JSON.stringify(created).includes("SuperBlindBskyPassword!1"), false);
    assert.equal(JSON.stringify(created).includes("brand.bsky.social"), false);
    assert.equal(spawnCalls[0].pinentry, "1");
    assert.equal(spawnCalls[0].args.join(" ").includes("SuperBlindBskyPassword!1"), false);
    assert.ok(spawnCalls[0].stdinData.includes("Password: SuperBlindBskyPassword!1"));

    // Blind update edits fields via stdin only
    const updated = await lp.upsertEntry({
      name: "Discord",
      folder: "Social",
      username: "disc-u2",
      password: "UpdatedDiscPassword!2",
      url: "https://discord.com",
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.created, false);
    assert.equal(updated.id, "9003");
    assert.equal(JSON.stringify(updated).includes("UpdatedDiscPassword!2"), false);
    const editCalls = spawnCalls.slice(1);
    assert.ok(editCalls.some((c) => c.args.includes("--password") && c.stdinData === "UpdatedDiscPassword!2\n"));
    assert.ok(editCalls.every((c) => !c.args.join(" ").includes("UpdatedDiscPassword!2")));
  });

  it("blindly cross-saves credentials via importFromLastPass, exportToLastPass, and mirrorLastPass", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-vault-bridge-"));
    const sheetId = "sheet-bridge-123";
    const pass = "BridgeVaultKey!999";
    const rowsState = [
      ["Site", "Username", "Password", "URL", "Category", "Notes"],
    ];

    const mockSheets = {
      hasServiceAccount: () => true,
      async getValues() {
        return rowsState.map((r) => [...r]);
      },
      async updateRange(_sid, range, values) {
        const m = String(range).match(/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
        assert.ok(m, `unexpected range ${range}`);
        const rowIdx = parseInt(m[2], 10) - 1;
        const startCol = m[1].charCodeAt(0) - 65;
        while (rowsState.length <= rowIdx) rowsState.push([]);
        for (let c = 0; c < values[0].length; c += 1) {
          rowsState[rowIdx][startCol + c] = values[0][c];
        }
        return { updatedCells: values[0].length };
      },
    };

    const lpEntries = [
      { id: "5001", name: "reddit.com", category: "Social", url: "https://reddit.com", username: "brand_u", password: "BrandRedditPassword!", notes: "SENSITIVE RAW NOTE" },
      { id: "5002", name: "reddit.com", category: "", url: "https://reddit.com", username: "other_u", password: "OtherRedditPassword!", notes: "" },
    ];
    const upserted = [];
    let lpLoggedIn = true;

    const mockLp = {
      async getStatus() {
        return { installed: true, binaryPath: "/usr/bin/lpass", version: "1.6.2", loggedIn: lpLoggedIn, error: null };
      },
      async listEntries() {
        return lpEntries.map((e) => ({
          id: e.id,
          site: e.name,
          category: e.category,
          url: e.url,
          serviceId: null,
          hasUsername: Boolean(e.username),
          hasPassword: true,
          source: "lastpass",
        }));
      },
      async resolveEntryMetadata(query) {
        const matches = lpEntries.filter(
          (e) => e.id === query || `${e.category}/${e.name}`.toLowerCase() === String(query).toLowerCase() || e.name.toLowerCase() === String(query).toLowerCase()
        );
        if (matches.length === 1) {
          const m = matches[0];
          return { id: m.id, site: m.name, category: m.category, url: m.url, serviceId: null, hasUsername: true, hasPassword: true, source: "lastpass" };
        }
        if (matches.length > 1) {
          throw Object.assign(new Error("Ambiguous LastPass entry"), {
            statusCode: 409,
            candidates: matches.map((m) => ({ id: m.id, site: m.name, category: m.category, url: m.url })),
          });
        }
        throw Object.assign(new Error("Not found"), { statusCode: 404 });
      },
      async resolveSecret(id) {
        const m = lpEntries.find((e) => e.id === id);
        if (!m) throw Object.assign(new Error("Not found"), { statusCode: 404 });
        return { id: m.id, site: m.name, serviceId: null, username: m.username, password: m.password, url: m.url, category: m.category, notes: m.notes, source: "lastpass" };
      },
      async upsertEntry(entry) {
        if (!lpLoggedIn) {
          throw Object.assign(new Error("LastPass CLI is not logged in"), { statusCode: 401 });
        }
        upserted.push({ ...entry });
        return {
          ok: true,
          created: true,
          id: `lp-${upserted.length}`,
          site: entry.name,
          category: entry.folder,
          url: entry.url,
          hasUsername: Boolean(entry.username),
          hasPassword: Boolean(entry.password),
          source: "lastpass",
        };
      },
    };

    const vault = createVaultClient({ clusterDir: tmpDir, sheetsClient: mockSheets, lastpassClient: mockLp });
    vault.saveConfig({ sheetId });
    vault.saveLastPassConfig({ enabled: true });
    vault.writeLocalKey(pass);

    // Dry-run does not mutate Waymark sheet
    const dryRes = await vault.importFromLastPass([{ query: "5001", site: "Reddit (brand)", serviceId: "social-reddit-brand", category: "Social" }], { dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.imported.length, 1);
    assert.equal(rowsState.length, 1);

    // Ambiguous name fails closed with 409
    const ambigRes = await vault.importFromLastPass(["reddit.com"]);
    assert.equal(ambigRes.ok, false);
    assert.equal(ambigRes.errors[0].statusCode, 409);
    assert.equal(JSON.stringify(ambigRes).includes("BrandRedditPassword!"), false);

    // Exact ID transfers blindly, encrypts password, omits raw LP notes and secrets from return
    const pullRes = await vault.importFromLastPass([
      { query: "5001", site: "Reddit (brand)", serviceId: "social-reddit-brand", category: "Social" },
    ]);
    assert.equal(pullRes.ok, true);
    assert.equal(pullRes.imported.length, 1);
    assert.equal(JSON.stringify(pullRes).includes("BrandRedditPassword!"), false);
    assert.equal(JSON.stringify(pullRes).includes("brand_u"), false);
    assert.equal(JSON.stringify(pullRes).includes("SENSITIVE RAW NOTE"), false);
    assert.equal(isEncrypted(rowsState[1][2]), true);
    assert.equal(rowsState[1][5].includes("SENSITIVE RAW NOTE"), false);
    assert.equal(rowsState[1][5].includes("lpId=5001"), true);
    assert.equal((await vault.resolveSecret("social-reddit-brand", { source: "waymark" })).password, "BrandRedditPassword!");

    // Dual-save mirrorLastPass writes to both Waymark and LastPass
    const dual = await vault.setSecretEntry({
      site: "Blog bluesky Account",
      serviceId: "blog-bluesky-account",
      username: "blog@example.com",
      password: "DualSavedPassword!1",
      url: "https://bsky.app",
      category: "Blog",
      mirrorLastPass: true,
      lpFolder: "Social",
    });
    assert.equal(dual.encrypted, true);
    assert.equal(dual.lastpass.ok, true);
    assert.equal(JSON.stringify(dual).includes("DualSavedPassword!1"), false);
    assert.equal(upserted.length, 1);
    assert.equal(upserted[0].folder, "Social");
    assert.equal(upserted[0].password, "DualSavedPassword!1");

    // Blind Waymark -> LastPass export
    const pushRes = await vault.exportToLastPass(["social-reddit-brand"], { lpFolder: "Social" });
    assert.equal(pushRes.ok, true);
    assert.equal(JSON.stringify(pushRes).includes("BrandRedditPassword!"), false);
    assert.equal(upserted.length, 2);
    assert.equal(upserted[1].password, "BrandRedditPassword!");

    // When LastPass is logged out, dual-save still succeeds on Waymark and reports skipped
    lpLoggedIn = false;
    const skippedDual = await vault.setSecretEntry({
      site: "Blog devto Account",
      serviceId: "blog-devto-account",
      username: "blog@example.com",
      password: "WaymarkStillSaves!2",
      url: "https://dev.to",
      category: "Blog",
      mirrorLastPass: true,
      lpFolder: "Social",
    });
    assert.equal(skippedDual.encrypted, true);
    assert.equal(skippedDual.lastpass.ok, false);
    assert.equal(skippedDual.lastpass.skipped, true);
  });
});
