"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { createVaultClient, defaultServiceAccountPath, redactSecrets, startIntakeServer } = require("../../shared/vault");
const { filterNodes, getNode, resolveSshTarget, runSshCommand } = require("./cluster");

function parseFlag(args, flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return null;
}

function shellQuote(arg) {
  return "'" + String(arg).replace(/'/g, "'\\''") + "'";
}

function readPassphraseHidden(promptText = "Enter vault passphrase (input hidden): ") {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      const chunks = [];
      process.stdin.on("data", (c) => chunks.push(c));
      process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8").trim()));
      process.stdin.on("error", reject);
      return;
    }

    process.stdout.write(promptText);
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
    console.log("  (no entries found in vault)");
    return;
  }
  console.log("  Row  Source    Site                 Service    Category      User  Pass  Enc?  Decrypt?");
  console.log("  ---  --------  -------------------  ---------  ------------  ----  ----  ----  --------");
  for (const e of entries) {
    const rowLabel = e.rowNumber != null ? String(e.rowNumber) : "-";
    const srcLabel = String(e.source || "waymark");
    console.log(
      `  ${rowLabel.padEnd(3)}  ${srcLabel.slice(0, 8).padEnd(8)}  ${String(e.site || "-").slice(0, 19).padEnd(19)}  ${String(e.serviceId || "-").slice(0, 9).padEnd(9)}  ${String(e.category || "-").slice(0, 12).padEnd(12)}  ${(e.hasUsername ? "yes" : "no").padEnd(4)}  ${(e.hasPassword ? "yes" : "no").padEnd(4)}  ${(e.passwordEncrypted ? "yes" : "no").padEnd(4)}  ${e.canDecrypt ? "ok" : "FAIL"}`
    );
  }
}

function formatLastPassSummary(lp = {}) {
  const parts = [];
  if (lp.installed) {
    const ver = lp.version ? `v${lp.version}` : "installed";
    parts.push(`${ver} (${lp.binaryPath || "lpass"})`);
  } else {
    parts.push("not installed");
  }
  parts.push(lp.enabled ? "enabled" : "disabled");
  parts.push(lp.loggedIn ? "logged in" : "logged out");
  if (lp.folder) parts.push(`folder=${lp.folder}`);
  return parts.join(" | ");
}

function printLastPassSearchTable(entries) {
  if (!entries.length) {
    console.log("  (no matching LastPass entries found)");
    return;
  }
  console.log("  ID                   Folder               Site                      User?  URL");
  console.log("  -------------------  -------------------  ------------------------  -----  --------------------------------");
  for (const e of entries) {
    console.log(
      `  ${String(e.id || "-").slice(0, 19).padEnd(19)}  ${String(e.category || "-").slice(0, 19).padEnd(19)}  ${String(e.site || "-").slice(0, 24).padEnd(24)}  ${(e.hasUsername ? "yes" : "no").padEnd(5)}  ${String(e.url || "").slice(0, 48)}`
    );
  }
}

function collectPositionalArgs(args = [], valueFlags = []) {
  const out = [];
  const valSet = new Set(valueFlags);
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (valSet.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith("--")) continue;
    out.push(a);
  }
  return out;
}

function parseSourceFlag(args) {
  const raw = parseFlag(args, "--source");
  if (!raw) return "auto";
  const val = String(raw).trim().toLowerCase();
  if (!["auto", "waymark", "lastpass"].includes(val)) {
    throw new Error(`Invalid --source '${raw}' (expected auto|waymark|lastpass)`);
  }
  return val;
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
    console.log(`  Providers:       ${status.providers && status.providers.length ? status.providers.join(", ") : "(none)"}`);
    console.log(`  Sheet ID:        ${status.sheetId || "(none)"}`);
    console.log(`  Waymark URL:     ${status.sheetUrl || "(none)"}`);
    console.log(`  Local Key:       ${status.keyPresent ? `present (${status.keyPath}, sha256:${status.keyFingerprint})` : "missing"}`);
    console.log(`  Service Account: ${status.serviceAccountPresent ? "present" : "missing"}`);
    console.log(`  LastPass CLI:    ${formatLastPassSummary(status.lastpass)}`);
    if (status.lastpass && status.lastpass.error) {
      console.log(`  LastPass Error:  ${status.lastpass.error}`);
    }
    if (status.error) {
      console.log(`  Sheet Error:     ${status.error}`);
    } else if (status.configured) {
      console.log(`  Entries (${status.entries.length}):`);
      printEntriesTable(status.entries);
    }
    return;
  }

  if (sub === "list") {
    const source = parseSourceFlag(rest);
    const status = await vault.getMetadataStatus();
    const entries =
      source === "auto"
        ? status.entries
        : status.entries.filter((e) => (e.source || "waymark") === source);
    if (asJson) {
      console.log(JSON.stringify({ ok: true, entries }, null, 2));
      return;
    }
    printEntriesTable(entries);
    return;
  }

  if (sub === "lastpass") {
    const action = rest[0] && !rest[0].startsWith("-") ? rest[0] : "status";
    const actionArgs = rest[0] && !rest[0].startsWith("-") ? rest.slice(1) : rest;

    if (action === "status") {
      const meta = await vault.getMetadataStatus();
      const out = {
        ok: true,
        providers: meta.providers,
        ...meta.lastpass,
      };
      if (asJson) {
        console.log(JSON.stringify(out, null, 2));
        return;
      }
      console.log("LastPass CLI Vault Provider");
      console.log(`  Installed:   ${out.installed ? `yes (${out.binaryPath}${out.version ? `, v${out.version}` : ""})` : "no"}`);
      console.log(`  Logged In:   ${out.loggedIn ? "yes" : "no"}`);
      console.log(`  Enabled:     ${out.enabled ? "yes" : "no"}`);
      console.log(`  Folder:      ${out.folder || "(all folders)"}`);
      console.log(`  Sync Mode:   ${out.sync}`);
      console.log(`  Providers:   ${out.providers && out.providers.length ? out.providers.join(", ") : "(none)"}`);
      if (out.error) {
        console.log(`  Error:       ${out.error}`);
      }
      if (!out.loggedIn) {
        console.log("  Next step:   Run 'lpass login <your-email>' in your terminal, then './scripts/clusterctl secrets lastpass enable [--folder PocketCloud]'");
      }
      return;
    }

    if (action === "enable") {
      const folder = parseFlag(actionArgs, "--folder");
      const priority = parseFlag(actionArgs, "--priority");
      const sync = parseFlag(actionArgs, "--sync");
      const binary = parseFlag(actionArgs, "--binary");
      const only = actionArgs.includes("--only");
      if (priority && !["first", "fallback"].includes(priority)) {
        throw new Error(`Invalid --priority '${priority}' (expected first|fallback)`);
      }
      if (sync && !["auto", "now", "no"].includes(sync)) {
        throw new Error(`Invalid --sync '${sync}' (expected auto|now|no)`);
      }
      const saved = vault.saveLastPassConfig({
        enabled: true,
        folder: folder !== null ? folder : undefined,
        sync: sync !== null ? sync : undefined,
        binary: binary !== null ? binary : undefined,
        priority: priority || "fallback",
        only,
      });
      const lpStatus = await vault.getLastPassStatus();
      const out = {
        ok: true,
        providers: saved.providers,
        ...lpStatus,
      };
      if (asJson) {
        console.log(JSON.stringify(out, null, 2));
        return;
      }
      console.log("Enabled LastPass CLI vault provider.");
      console.log(`  Providers:   ${out.providers.join(", ")}`);
      console.log(`  Folder:      ${out.folder || "(all folders)"}`);
      console.log(`  Sync Mode:   ${out.sync}`);
      console.log(`  Logged In:   ${out.loggedIn ? "yes" : "no"}`);
      if (!out.loggedIn) {
        console.log("  Note:        Run 'lpass login <your-email>' in your terminal before resolving LastPass entries.");
      }
      return;
    }

    if (action === "disable") {
      const saved = vault.saveLastPassConfig({ enabled: false });
      const lpStatus = await vault.getLastPassStatus();
      const out = {
        ok: true,
        providers: saved.providers || [],
        ...lpStatus,
      };
      if (asJson) {
        console.log(JSON.stringify(out, null, 2));
        return;
      }
      console.log("Disabled LastPass CLI vault provider (Waymark config preserved).");
      console.log(`  Providers:   ${out.providers.length ? out.providers.join(", ") : "(none)"}`);
      return;
    }

    if (action === "search") {
      const folder = parseFlag(actionArgs, "--folder");
      const pos = collectPositionalArgs(actionArgs, ["--folder", "--sync"]);
      const query = pos.join(" ").trim();
      const entries = await vault.searchLastPassEntries({
        query,
        folder: folder !== null ? folder : undefined,
      });
      if (asJson) {
        console.log(JSON.stringify({ ok: true, count: entries.length, entries }, null, 2));
        return;
      }
      printLastPassSearchTable(entries);
      return;
    }

    throw new Error(`Unknown secrets lastpass action '${action}' (expected status|enable|disable|search)`);
  }

  if (sub === "pull-lastpass" || sub === "import-lastpass" || sub === "bridge") {
    const queries = collectPositionalArgs(rest, ["--site", "--service", "--category", "--folder", "--notes", "--sync"]);
    if (queries.length === 0) {
      throw new Error(
        "Usage: clusterctl secrets pull-lastpass <id-or-name...> [--site <label>] [--service <id>] [--category <cat>] [--folder <f>] [--notes <n>] [--dry-run] [--no-overwrite] [--json]"
      );
    }
    const siteOverride = parseFlag(rest, "--site");
    const serviceOverride = parseFlag(rest, "--service");
    const categoryOverride = parseFlag(rest, "--category") || "";
    const folderOverride = parseFlag(rest, "--folder") || "";
    const notesOverride = parseFlag(rest, "--notes") || "";
    const syncOverride = parseFlag(rest, "--sync") || undefined;
    const dryRun = rest.includes("--dry-run");
    const overwrite = !rest.includes("--no-overwrite");

    if ((siteOverride || serviceOverride) && queries.length > 1) {
      throw new Error("Do not combine --site or --service with multiple LastPass queries in a single call.");
    }

    const specs = queries.map((q) => ({
      query: q,
      ...(siteOverride ? { site: siteOverride } : {}),
      ...(serviceOverride ? { serviceId: serviceOverride } : {}),
      ...(categoryOverride ? { category: categoryOverride } : {}),
      ...(folderOverride ? { folder: folderOverride } : {}),
      ...(notesOverride ? { notes: notesOverride } : {}),
    }));

    const result = await vault.importFromLastPass(specs, {
      folder: folderOverride,
      category: categoryOverride,
      sync: syncOverride,
      dryRun,
      overwrite,
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    console.log(`Blind LastPass -> Waymark Vault ${dryRun ? "(dry-run)" : "transfer"}: imported=${result.imported.length}, skipped=${result.skipped.length}, errors=${result.errors.length}`);
    for (const item of result.imported) {
      console.log(
        `  - ${dryRun ? "[DRY]" : `[row ${item.rowNumber}]`} ${item.site} (lpId=${item.matchedId}, service=${item.serviceId || "-"}, cat=${item.category || "-"})`
      );
    }
    for (const sk of result.skipped) {
      console.log(`  - [SKIP:${sk.reason}] ${sk.site || sk.query} (lpId=${sk.matchedId || "-"})`);
    }
    for (const er of result.errors) {
      console.error(`  - [ERR] ${er.query}: ${er.error}`);
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (sub === "push-lastpass" || sub === "export-lastpass") {
    const queries = collectPositionalArgs(rest, ["--lp-folder", "--sync"]);
    if (queries.length === 0) {
      throw new Error("Usage: clusterctl secrets push-lastpass <site-or-service...> [--lp-folder <f>] [--dry-run] [--json]");
    }
    const lpFolder = parseFlag(rest, "--lp-folder") || "Social";
    const syncOverride = parseFlag(rest, "--sync") || undefined;
    const dryRun = rest.includes("--dry-run");

    const result = await vault.exportToLastPass(queries, { lpFolder, sync: syncOverride, dryRun });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    console.log(`Blind Waymark Vault -> LastPass ${dryRun ? "(dry-run)" : "transfer"}: exported=${result.exported.length}, errors=${result.errors.length}`);
    for (const item of result.exported) {
      console.log(
        `  - ${dryRun ? "[DRY]" : item.created ? "[CREATED]" : "[UPDATED]"} ${item.category ? `${item.category}/` : ""}${item.site}${item.id ? ` (id=${item.id})` : ""}`
      );
    }
    for (const er of result.errors) {
      console.error(`  - [ERR] ${er.query}: ${er.error}`);
    }
    if (!result.ok) process.exitCode = 1;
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

  if (sub === "set") {
    const site = parseFlag(rest, "--site");
    const serviceId = parseFlag(rest, "--service") || "";
    const username = parseFlag(rest, "--username") || "";
    const url = parseFlag(rest, "--url") || "";
    const category = parseFlag(rest, "--category") || "Cluster";
    const notes = parseFlag(rest, "--notes") || "";
    const mirrorLastPass = rest.includes("--also-lastpass");
    const lpFolder = parseFlag(rest, "--lp-folder") || "";
    if (!site && !serviceId) {
      throw new Error(
        "Usage: clusterctl secrets set --site <name> [--service <id>] [--username <u>] [--url <url>] [--category <cat>] [--notes <notes>] [--also-lastpass] [--lp-folder <f>]"
      );
    }
    const nonFlagArgs = rest.filter((a, i) => {
      if (a.startsWith("--")) return false;
      const prev = rest[i - 1];
      return !prev || !prev.startsWith("--");
    });
    if (nonFlagArgs.length > 0) {
      throw new Error("Do not pass passwords on the command line; pipe via stdin or enter at the hidden prompt.");
    }
    const password = await readPassphraseHidden("Enter secret/password (input hidden): ");
    const res = await vault.setSecretEntry({
      site: site || serviceId,
      serviceId,
      username,
      password,
      url,
      category,
      notes,
      mirrorLastPass,
      lpFolder,
    });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    } else {
      const lpNote = res.lastpass
        ? res.lastpass.ok
          ? ` | LastPass=${res.lastpass.created ? "created" : "updated"}`
          : ` | LastPass=skipped (${res.lastpass.error})`
        : "";
      console.log(`Saved encrypted entry (row ${res.rowNumber}): ${res.site} [service=${res.serviceId || "-"}]${lpNote}`);
    }
    return;
  }

  if (sub === "request") {
    const site = parseFlag(rest, "--site");
    const serviceId = parseFlag(rest, "--service") || "";
    const username = parseFlag(rest, "--username") || "";
    const url = parseFlag(rest, "--url") || "";
    const category = parseFlag(rest, "--category") || "Cluster";
    const notes = parseFlag(rest, "--notes") || "";
    const reason = parseFlag(rest, "--reason") || "";
    const ttlSecRaw = parseFlag(rest, "--ttl-sec");
    const portRaw = parseFlag(rest, "--port");
    const shouldOpen = rest.includes("--open");
    const mirrorLastPass = rest.includes("--also-lastpass");
    const lpFolder = parseFlag(rest, "--lp-folder") || "";
    if (!site && !serviceId) {
      throw new Error(
        "Usage: clusterctl secrets request --site <name> [--service <id>] [--username <u>] [--url <url>] [--category <cat>] [--notes <notes>] [--reason \"...\"] [--also-lastpass] [--lp-folder <f>] [--ttl-sec 600] [--port 0] [--open] [--json]"
      );
    }
    const ttlMs = ttlSecRaw ? Math.max(5000, (parseInt(ttlSecRaw, 10) || 600) * 1000) : 600000;
    const port = portRaw ? Math.max(0, parseInt(portRaw, 10) || 0) : 0;

    const intake = await startIntakeServer({
      vault,
      site: site || serviceId,
      serviceId,
      username,
      url,
      category,
      notes,
      reason,
      port,
      ttlMs,
      mirrorLastPass,
      lpFolder,
    });

    const onSignal = () => {
      intake.close().finally(() => process.exit(130));
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    const lines = [
      `One-Time Secret Drop ready for '${site || serviceId}' (expires in ${Math.round(ttlMs / 1000)}s):`,
    ];
    if (intake.remoteUrl) lines.push(`  Remote URL: ${intake.remoteUrl}`);
    lines.push(`  Local URL:  ${intake.localUrl}`);
    if (intake.lanUrl) lines.push(`  LAN URL:    ${intake.lanUrl}`);
    lines.push("Waiting for encrypted submission in browser...");
    fs.writeSync(1, lines.join("\n") + "\n");

    if (shouldOpen) {
      try {
        const opener = spawn("xdg-open", [intake.localUrl], { detached: true, stdio: "ignore" });
        opener.unref();
      } catch {}
    }

    try {
      const saved = await intake.waitForCompletion();
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, ...saved }, null, 2));
      } else {
        console.log(`Encrypted & saved to Pocket Cloud Vault (row ${saved.rowNumber}): ${saved.site}`);
      }
      return;
    } catch (err) {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      await intake.close().catch(() => {});
      throw err;
    }
  }

  if (sub === "add-placeholder") {
    const site = parseFlag(rest, "--site");
    const serviceId = parseFlag(rest, "--service") || "";
    const username = parseFlag(rest, "--username") || "";
    const url = parseFlag(rest, "--url") || "";
    const category = parseFlag(rest, "--category") || "Cluster";
    const notes = parseFlag(rest, "--notes") || "";
    if (!site) {
      throw new Error(
        "Usage: clusterctl secrets add-placeholder --site <name> [--service <id>] [--username <u>] [--url <url>] [--category <cat>] [--notes <notes>]"
      );
    }
    const res = await vault.ensureEntry({ site, serviceId, username, url, category, notes });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    } else {
      console.log(
        `${res.created ? "Added vault placeholder" : "Vault entry already exists"} (row ${res.rowNumber}): ${res.site} [service=${res.serviceId || "-"}]`
      );
      console.log(`  Has password: ${res.hasPassword ? "yes" : "no"}`);
      if (res.sheetUrl) {
        console.log(`  Waymark URL:  ${res.sheetUrl}`);
      }
      if (!res.hasPassword) {
        console.log("  Enter the password directly in Waymark, then run `clusterctl secrets encrypt-sheet`.");
      }
    }
    return;
  }

  if (sub === "sudo") {
    const sepIdx = rest.indexOf("--");
    const optArgs = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
    const cmdParts = sepIdx >= 0 ? rest.slice(sepIdx + 1) : [];
    const nodeId = optArgs[0] && !optArgs[0].startsWith("-") ? optArgs[0] : null;
    const site = parseFlag(optArgs, "--site");
    const source = parseSourceFlag(optArgs);
    const timeoutRaw = parseFlag(optArgs, "--timeout");
    const timeoutMs = timeoutRaw ? Math.max(1000, parseInt(timeoutRaw, 10) || 300000) : 300000;
    if (!nodeId || !site || cmdParts.length === 0) {
      throw new Error("Usage: clusterctl secrets sudo <node> --site <site> [--source auto|waymark|lastpass] [--timeout <ms>] -- <command...>");
    }

    const secret = await vault.resolveSecret(site, { source });
    if (!secret.password) {
      const cfg = vault.getConfig();
      const urlHint = cfg && cfg.sheetUrl ? ` (${cfg.sheetUrl})` : "";
      throw new Error(`Password cell for '${site}' is empty. Enter it in Waymark Vault${urlHint} and run 'clusterctl secrets encrypt-sheet'.`);
    }

    const node = getNode(nodeId);
    const sshInfo = await resolveSshTarget(node);
    const quotedCmd = cmdParts.map(shellQuote).join(" ");
    const remoteCmd = `sudo -S -p '' -- sh -c 'export DEBIAN_FRONTEND=noninteractive; exec "$@" < /dev/null' _ ${quotedCmd}`;
    const toRedact = [secret.password].filter(Boolean);

    const exitCode = await new Promise((resolve) => {
      const sshArgs = [
        "-T",
        "-p",
        String(sshInfo.port),
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "StrictHostKeyChecking=accept-new",
        sshInfo.target,
        remoteCmd,
      ];
      const child = spawn("ssh", sshArgs, { stdio: ["pipe", "pipe", "pipe"] });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGTERM"); } catch {}
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        process.stdout.write(redactSecrets(chunk.toString("utf8"), toRedact));
      });
      child.stderr.on("data", (chunk) => {
        process.stderr.write(redactSecrets(chunk.toString("utf8"), toRedact));
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (timedOut) {
          console.error(`Remote sudo command timed out after ${timeoutMs}ms`);
          resolve(124);
          return;
        }
        resolve(code ?? 1);
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        console.error(redactSecrets(err.message, toRedact));
        resolve(1);
      });

      child.stdin.write(secret.password + "\n");
      child.stdin.end();
    });
    process.exit(exitCode);
  }

  if (sub === "run") {
    const sepIdx = rest.indexOf("--");
    const optArgs = sepIdx >= 0 ? rest.slice(0, sepIdx) : rest;
    const site = parseFlag(optArgs, "--site");
    const source = parseSourceFlag(optArgs);
    const cmdParts = sepIdx >= 0 ? rest.slice(sepIdx + 1) : [];
    if (!site || cmdParts.length === 0) {
      throw new Error("Usage: clusterctl secrets run --site <site> [--source auto|waymark|lastpass] -- <command...>");
    }
    const secret = await vault.resolveSecret(site, { source });
    const toRedact = [secret.password].filter(Boolean);
    const childEnv = {
      ...process.env,
      VAULT_SITE: secret.site || "",
      VAULT_USERNAME: secret.username || "",
      VAULT_PASSWORD: secret.password || "",
      VAULT_URL: secret.url || "",
      VAULT_SOURCE: secret.source || "",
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

  throw new Error(
    `Unknown secrets subcommand '${sub}' (expected status|list|lastpass|pull-lastpass|push-lastpass|init|set-key|set|request|encrypt-sheet|sync|add-placeholder|sudo|run)`
  );
}

module.exports = {
  handleSecretsCommand,
};
