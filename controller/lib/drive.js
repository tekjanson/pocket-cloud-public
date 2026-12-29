"use strict";

const {
  createDriveIndexStore,
  buildScopes,
  loadOAuthClientConfig,
  buildAuthUrl,
  exchangeCodeForToken,
  discoverAccounts,
  runLocalCallbackAuth,
  crawlAccount,
  buildInventoryReport,
} = require("../../shared/drive-indexer");
const { syncAndroidPhoneContacts, syncGoogleContacts } = require("./phone-contacts");

function parseFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  return null;
}

function collectPositional(args, valueFlags) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const cur = args[i];
    if (valueFlags.has(cur)) {
      i += 1;
      continue;
    }
    if (cur.startsWith("--")) continue;
    out.push(cur);
  }
  return out;
}

async function handleDriveAuth(subArgs, asJson) {
  const account = parseFlagValue(subArgs, "--account");
  const portStr = parseFlagValue(subArgs, "--port");
  const port = portStr ? parseInt(portStr, 10) : null;
  const redirectArg = parseFlagValue(subArgs, "--redirect-uri");
  const code = parseFlagValue(subArgs, "--code");
  const credentialsPath = parseFlagValue(subArgs, "--credentials");
  const withContacts = subArgs.includes("--with-contacts");
  const withGmail = subArgs.includes("--with-gmail");
  const urlOnly = subArgs.includes("--url-only");

  const cfg = loadOAuthClientConfig({
    credentialsPath,
    redirectUri: redirectArg || (port ? `http://127.0.0.1:${port}/callback` : null),
  });
  const scopes = buildScopes({ withContacts, withGmail });

  if (code) {
    const res = await exchangeCodeForToken({
      code,
      clientId: cfg.clientId,
      clientSecret: cfg.clientSecret,
      redirectUri: cfg.redirectUri,
    });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(`Authorized ${res.email} (${res.displayName})`);
      console.log(`  fullDriveScope: ${res.fullDriveScope}`);
      console.log(`  tokenPath:      ${res.tokenPath}`);
    }
    return;
  }

  if (port && !urlOnly) {
    const res = await runLocalCallbackAuth({
      port,
      clientId: cfg.clientId,
      clientSecret: cfg.clientSecret,
      scopes,
      loginHint: account,
      onAuthUrl: (authUrl) => {
        console.log(`Open this URL to authorize (${account || "any Google account"}):`);
        console.log(authUrl);
      },
    });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    else console.log(`Authorized ${res.email} (fullDriveScope=${res.fullDriveScope})`);
    return;
  }

  const authUrl = buildAuthUrl({
    clientId: cfg.clientId,
    redirectUri: cfg.redirectUri,
    scopes,
    loginHint: account,
  });
  if (asJson) {
    console.log(JSON.stringify({ ok: true, account: account || null, redirectUri: cfg.redirectUri, authUrl }, null, 2));
  } else if (urlOnly) {
    console.log(authUrl);
  } else {
    console.log(`Open this URL in your browser${account ? ` for ${account}` : ""}:`);
    console.log(authUrl);
    console.log("\nAfter approving, copy the redirected URL (or code) and run:");
    console.log('  ./scripts/clusterctl drive auth --code "<PASTE_CALLBACK_URL_OR_CODE>"');
  }
}

async function handleDriveScan(subArgs, asJson) {
  const account = parseFlagValue(subArgs, "--account");
  const full = subArgs.includes("--full");
  const includeWaymarkFallback = subArgs.includes("--include-waymark-fallback");

  const accounts = await discoverAccounts({
    includeWaymarkFallback,
    targetAccount: account,
  });
  if (!accounts.length) {
    throw new Error(
      "No authorized Drive indexer tokens found. Run './scripts/clusterctl drive auth' first " +
        "(or pass --include-waymark-fallback for Waymark drive.file tokens)."
    );
  }

  const store = createDriveIndexStore();
  const results = [];
  for (const acc of accounts) {
    results.push(await crawlAccount(store, acc, { full }));
  }

  if (asJson) {
    console.log(JSON.stringify({ ok: true, results }, null, 2));
    return;
  }
  for (const r of results) {
    console.log(
      `${r.account} [${r.mode}, fullDriveScope=${r.fullDriveScope}]: ` +
        `${r.totalFiles} total (${r.realFiles} real, ${r.ignoredFiles} ignored)`
    );
  }
}

/**
 * Dispatch `clusterctl drive <subcommand>` CLI commands.
 * @param {string[]} rest
 */
async function handleDriveCommand(rest = []) {
  const sub = rest[0] || "status";
  const subArgs = rest.slice(1);
  const asJson = subArgs.includes("--json");
  const store = createDriveIndexStore();

  if (sub === "auth") {
    await handleDriveAuth(subArgs, asJson);
    return;
  }
  if (sub === "scan") {
    await handleDriveScan(subArgs, asJson);
    return;
  }
  if (sub === "status") {
    const st = store.stats(parseFlagValue(subArgs, "--account"));
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...st }, null, 2));
      return;
    }
    if (!st.exists) {
      console.log(`Drive index not initialized yet (${st.dbPath}). Run './scripts/clusterctl drive scan'.`);
      return;
    }
    console.log(`Drive Index: ${st.dbPath}`);
    console.log(
      `Totals: ${st.totalFiles} files (${st.realFiles} real, ${st.ignoredFiles} ignored) | ` +
        `pending extract=${st.pendingExtract}, classify=${st.pendingClassify}`
    );
    for (const a of st.accounts) {
      console.log(
        `  - ${a.email}: ${a.total_files} total (${a.real_files} real, ${a.ignored_files} ignored) ` +
          `fullDriveScope=${Boolean(a.full_drive_scope)} lastScan=${a.last_scan_at || "never"}`
      );
    }
    return;
  }
  if (sub === "search") {
    const account = parseFlagValue(subArgs, "--account");
    const mime = parseFlagValue(subArgs, "--mime");
    const limStr = parseFlagValue(subArgs, "--limit");
    const limit = limStr ? parseInt(limStr, 10) || 25 : 25;
    const includeIgnored = subArgs.includes("--include-ignored");
    const terms = collectPositional(subArgs, new Set(["--account", "--mime", "--limit"]));
    const query = terms.join(" ").trim();
    if (!query) {
      throw new Error("Usage: clusterctl drive search <query...> [--account <email>] [--mime <substr>] [--limit N]");
    }
    const hits = store.search(query, { account, mime, includeIgnored, limit });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, query, count: hits.length, hits }, null, 2));
      return;
    }
    console.log(`Drive search '${query}': ${hits.length} match(es)`);
    for (const h of hits) {
      const dir = h.folder_path ? `${h.folder_path}/` : "";
      console.log(
        `  - [${h.account}] ${dir}${h.name} (${h.mime_type}) id=${h.file_id}` +
          (h.doc_kind ? ` [${h.doc_kind}]` : "")
      );
    }
    return;
  }
  if (sub === "report") {
    const account = parseFlagValue(subArgs, "--account");
    const rep = buildInventoryReport(store, account);
    if (asJson) {
      console.log(JSON.stringify(rep, null, 2));
      return;
    }
    console.log(`Drive Inventory Report (${account || "all accounts"})`);
    console.log(`  Total: ${rep.stats.totalFiles} | Real: ${rep.stats.realFiles} | Ignored: ${rep.stats.ignoredFiles}`);
    console.log("  Top MIME types (real):");
    for (const m of rep.stats.byMime.slice(0, 10)) {
      console.log(`    ${String(m.count).padStart(5)}  ${m.mimeType}`);
    }
    console.log("  Top folders (real):");
    for (const f of rep.stats.topFolders.slice(0, 10)) {
      console.log(`    ${String(f.count).padStart(5)}  ${f.folderPath || "(root/shared)"}`);
    }
    return;
  }

  if (sub === "sync-phones") {
    const pushToWaymark = !subArgs.includes("--no-sheet");
    const res = await syncAndroidPhoneContacts({ pushToWaymark });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `Synced ${res.phonesScanned} Android phone(s): found ${res.phoneContactsFound} entries, ` +
        `netNew=${res.netNewAdded}, addedToSheet=${res.addedToSheet}, totalContacts=${res.totalContacts}`
    );
    for (const n of res.byNode) {
      console.log(
        n.ok
          ? `  - ${n.nodeId}: ${n.contacts} contacts, ${n.callLogEntries} call-log entries (+${n.added} new)`
          : `  - ${n.nodeId}: skipped (${n.error})`
      );
    }
    return;
  }

  if (sub === "sync-contacts") {
    const account = parseFlagValue(subArgs, "--account");
    const pushToWaymark = !subArgs.includes("--no-sheet");
    const res = await syncGoogleContacts({ account, pushToWaymark });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `Synced ${res.accountsSynced} Google account(s): found ${res.googleContactsFound} contacts, ` +
        `netNew=${res.netNewAdded}, enriched=${res.enrichedExisting}, ` +
        `sheetAdded=${res.addedToSheet}, sheetUpdated=${res.updatedSheetRows}, totalContacts=${res.totalContacts}`
    );
    for (const a of res.byAccount) {
      console.log(`  - ${a.account}: ${a.found} found (+${a.added} new, ${a.enriched} enriched)`);
    }
    return;
  }

  throw new Error(`Unknown drive subcommand '${sub}' (expected auth|scan|sync-phones|sync-contacts|status|search|report)`);
}

module.exports = {
  handleDriveCommand,
};
