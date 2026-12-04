"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { createVaultClient, defaultServiceAccountPath, redactSecrets } = require("../../shared/vault");
const { filterNodes, getNode, resolveSshTarget, runSshCommand } = require("./cluster");

function parseFlag(args, flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return null;
}

function readPassphraseHidden() {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      const chunks = [];
      process.stdin.on("data", (c) => chunks.push(c));
      process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
      process.stdin.on("error", reject);
      return;
    }

    process.stdout.write("Enter vault passphrase (input hidden): ");
    const stdin = process.stdin;
    const prevRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let value = "";
    const onData = (ch) => {
      if (ch === "\r" || ch === "\n" || ch === "\u0004") {
        stdin.setRawMode(Boolean(prevRaw));
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        resolve(value.trim());
      } else if (ch === "\u0003") {
        stdin.setRawMode(Boolean(prevRaw));
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        reject(new Error("Cancelled"));
      } else if (ch === "\u007f" || ch === "\b") {
        if (value.length > 0) value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function streamFileOverSsh(sshInfo, remoteRelPath, localPath, mode = "600") {
  if (!fs.existsSync(localPath)) {
    return { skipped: true, reason: `Missing local file: ${localPath}` };
  }
  const buf = fs.readFileSync(localPath);
  const remoteDir = path.posix.dirname(remoteRelPath);
  const cmd = `mkdir -p ${remoteDir} && chmod 700 ${remoteDir} && cat > ${remoteRelPath} && chmod ${mode} ${remoteRelPath}`;
  const res = await runSshCommand(sshInfo, cmd, buf, 20000);
  if (!res.ok) {
    throw new Error(`SSH file sync failed for ${remoteRelPath}: ${res.stderr || res.stdout}`);
  }
  return { ok: true, remotePath: remoteRelPath, bytes: buf.length };
}

function printEntriesTable(entries) {
  if (!entries.length) {
    console.log("  (no entries found in Waymark sheet)");
    return;
  }
  console.log("  Row  Site                 Service    Category      User  Pass  Enc?  Decrypt?");
  console.log("  ---  -------------------  ---------  ------------  ----  ----  ----  --------");
  for (const e of entries) {
    console.log(
      `  ${String(e.rowNumber).padEnd(3)}  ${String(e.site || "-").slice(0, 19).padEnd(19)}  ${String(e.serviceId || "-").slice(0, 9).padEnd(9)}  ${String(e.category || "-").slice(0, 12).padEnd(12)}  ${(e.hasUsername ? "yes" : "no").padEnd(4)}  ${(e.hasPassword ? "yes" : "no").padEnd(4)}  ${(e.passwordEncrypted ? "yes" : "no").padEnd(4)}  ${e.canDecrypt ? "ok" : "FAIL"}`
    );
  }
}

/**
 * Execute `clusterctl secrets ...` subcommands without ever printing plaintext secrets or keys.
 */
async function handleSecretsCommand(args = []) {
  const sub = args[0] || "status";
  const rest = args.slice(1);
  const asJson = args.includes("--json");
  const vault = createVaultClient();

  if (sub === "status") {
    const status = await vault.getMetadataStatus();
    if (asJson) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    console.log(`Pocket Cloud Secret Vault`);
    console.log(`  Configured:      ${status.configured}`);
    console.log(`  Sheet ID:        ${status.sheetId || "(none)"}`);
    console.log(`  Waymark URL:     ${status.sheetUrl || "(none)"}`);
    console.log(`  Local Key:       ${status.keyPresent ? `present (${status.keyPath}, sha256:${status.keyFingerprint})` : "missing"}`);
    console.log(`  Service Account: ${status.serviceAccountPresent ? "present" : "missing"}`);
    if (status.error) {
      console.log(`  Sheet Error:     ${status.error}`);
    } else if (status.configured) {
      console.log(`  Entries (${status.entries.length}):`);
      printEntriesTable(status.entries);
    }
    return;
  }

  if (sub === "list") {
    const status = await vault.getMetadataStatus();
    if (asJson) {
      console.log(JSON.stringify({ ok: true, entries: status.entries }, null, 2));
      return;
    }
    printEntriesTable(status.entries);
    return;
  }

  if (sub === "init") {
    const sheetId = parseFlag(rest, "--sheet-id");
    const sheetUrl = parseFlag(rest, "--sheet-url") || "";
    const range = parseFlag(rest, "--range") || "A1:F200";
    if (!sheetId) {
      throw new Error("Usage: clusterctl secrets init --sheet-id <id> [--sheet-url <url>]");
    }
    const cfg = vault.saveConfig({ sheetId, sheetUrl, range });
    const keyInfo = vault.ensureLocalKey();
    const out = {
      ok: true,
      configPath: vault.configPath,
      sheetId: cfg.sheetId,
      sheetUrl: cfg.sheetUrl,
      keyPath: keyInfo.keyPath,
      keyCreated: keyInfo.created,
      keyFingerprint: keyInfo.fingerprint,
    };
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`Vault initialized.`);
      console.log(`  Config:      ${out.configPath}`);
      console.log(`  Key:         ${out.keyPath} (${out.keyCreated ? "generated new 0600 key" : "existing"}, sha256:${out.keyFingerprint})`);
      console.log(`  Sheet ID:    ${out.sheetId}`);
      if (out.sheetUrl) console.log(`  Waymark URL: ${out.sheetUrl}`);
    }
    return;
  }

  if (sub === "set-key") {
    if (rest.some((a) => !a.startsWith("-"))) {
      throw new Error("Do not pass the passphrase on the command line; pipe via stdin or enter at the hidden prompt.");
    }
    const passphrase = await readPassphraseHidden();
    const info = vault.writeLocalKey(passphrase);
    console.log(`Updated ${info.keyPath} (mode 0600, sha256:${info.fingerprint})`);
    return;
  }

  if (sub === "encrypt-sheet") {
    const res = await vault.encryptPlaintextPasswords();
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    } else {
      console.log(`Encrypted ${res.encryptedCount} plaintext password cell(s) across ${res.totalRows} row(s).`);
    }
    return;
  }

  if (sub === "sync") {
    const { loadSiteConfig } = require("../../shared/app-kit/site-config");
    const defaultTarget = (loadSiteConfig().nodes && loadSiteConfig().nodes.server) || "server-1";
    const targetArg = rest.find((a) => !a.startsWith("-")) || defaultTarget;
    const targets =
      targetArg === "all"
        ? filterNodes({}).filter((n) => n.platform === "linux")
        : [getNode(targetArg)];

    const saPath = defaultServiceAccountPath();
    const results = [];
    for (const node of targets) {
      const sshInfo = await resolveSshTarget(node);
      const rConfig = await streamFileOverSsh(sshInfo, "~/.cluster/vault.json", vault.configPath, "600");
      const rKey = await streamFileOverSsh(sshInfo, "~/.cluster/vault.key", vault.keyPath, "600");
      const rSa = await streamFileOverSsh(sshInfo, "~/.config/gcloud/waymark-service-account-key.json", saPath, "600");
      results.push({ nodeId: node.id, vaultJson: rConfig, vaultKey: rKey, serviceAccount: rSa });
    }
    if (asJson) {
      console.log(JSON.stringify({ ok: true, results }, null, 2));
    } else {
      for (const r of results) {
        console.log(`Synced vault config + key + service account (0600) -> ${r.nodeId}`);
      }
    }
    return;
  }

  if (sub === "run") {
    const site = parseFlag(rest, "--site");
    const sepIdx = rest.indexOf("--");
    const cmdParts = sepIdx >= 0 ? rest.slice(sepIdx + 1) : [];
    if (!site || cmdParts.length === 0) {
      throw new Error("Usage: clusterctl secrets run --site <site> -- <command...>");
    }
    const secret = await vault.resolveSecret(site);
    const toRedact = [secret.password].filter(Boolean);
    const childEnv = {
      ...process.env,
      VAULT_SITE: secret.site || "",
      VAULT_USERNAME: secret.username || "",
      VAULT_PASSWORD: secret.password || "",
      VAULT_URL: secret.url || "",
    };
    const exitCode = await new Promise((resolve) => {
      const child = spawn(cmdParts[0], cmdParts.slice(1), {
        env: childEnv,
        stdio: ["inherit", "pipe", "pipe"],
      });
      child.stdout.on("data", (chunk) => {
        process.stdout.write(redactSecrets(chunk.toString("utf8"), toRedact));
      });
      child.stderr.on("data", (chunk) => {
        process.stderr.write(redactSecrets(chunk.toString("utf8"), toRedact));
      });
      child.on("close", (code) => resolve(code ?? 1));
      child.on("error", (err) => {
        console.error(redactSecrets(err.message, toRedact));
        resolve(1);
      });
    });
    process.exit(exitCode);
  }

  throw new Error(`Unknown secrets subcommand '${sub}' (expected status|list|init|set-key|encrypt-sheet|sync|run)`);
}

module.exports = {
  handleSecretsCommand,
};
