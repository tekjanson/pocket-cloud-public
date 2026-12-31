#!/usr/bin/env node
"use strict";

process.stdout.on("error", (err) => {
  if (err && err.code === "EPIPE") process.exit(0);
});

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
const {
  REPO_ROOT,
  getClusterConfig,
  loadInventory,
  getNode,
  upsertNode,
  isUserEndpoint,
  applyNodeClassDefaults,
  nodeRequest,
  resolveSshTarget,
} = require("./lib/cluster");
const { getFleetStatus, dispatchWorkload, broadcastCommand, deployDirectoryToNodes, cleanupCluster } = require("./lib/ops");
const { loadCatalog, loadVersionHistory, listClusterApps, deployCatalogApp, bumpAppVersion, appAction, setAppEnv, syncEnvFileToApp } = require("./lib/apps");
const { updateCluster } = require("./lib/updater");
const { syncCluster, runDoctor } = require("./lib/doctor");
const { runBatteryBalance } = require("./lib/battery-balancer");
const { verifyCluster } = require("./lib/verify");
const { getGraphStore, syncGraph, callMediaApi, callSoundCasterApi, callHomeHubApi, executeCachedAction } = require("./lib/graph");
const { listGamepadTargets, getGamepadStatus, routeGamepad, setGamepadMode, pairGamepad, testGamepad, deployGamepad } = require("./lib/gamepad");
const { setupClusterTls, getTlsStatus } = require("./lib/tls");
const { handleSecretsCommand } = require("./lib/vault");
const { handleRemoteCommand } = require("./lib/remote");
const { handleDriveCommand } = require("./lib/drive");
const { handleBlogCommand } = require("./lib/blog");
const { handleVideoCommand } = require("./lib/video");
const { handleLlmCommand } = require("./lib/llm-pool");
const { handleBrowserCommand } = require("./lib/desktop-browser");
const { provisionAndroidE2eNodes, getE2ePoolStatus, runDistributedE2e } = require("./lib/e2e-runner");
const { startDashboard } = require("./dashboard");

function printUsage() {
  console.log(`clusterctl — Android Compute Cluster CLI

Usage:
  clusterctl status [--json]
  clusterctl nodes
  clusterctl node-class <nodeId> <endpoint|worker>
  clusterctl preflight [--serial SERIAL] [--json]
  clusterctl scrub [--serial SERIAL] [--apply] [--wipe-storage] [--wipe-personal] [--node-id ID] [--open-accounts] [--keep pkg1,pkg2] [--json]
  clusterctl sync
  clusterctl doctor [--fix] [--node <id>] [--json]
  clusterctl verify [--bt] [--failover] [--no-git] [--json]
  clusterctl cleanup [node|all] [--include-prev] [--json]
  clusterctl balance [status|run] [--apply] [--rotate] [--max-carriers N] [--min-carriers N] [--json]
  clusterctl travel [status [--json] | prepare <node> [--failover] | usb [--adb-forward]]
  clusterctl auth [status | pin [status|set|clear] | pair | link | token]
  clusterctl remote [status [--json] | token [--scope even-caster] [--days 90] [--json] | set-passphrase [--totp|--disable-totp] | totp [setup|disable] | revoke-sessions | connect --handle NAME --invite CODE | disconnect | invite [create|list|revoke] | google-home [status|setup|rotate|test-sync|test-query|test-exec]]
  clusterctl tls [setup [--node <id>] [--force-ca] | renew [--node <id>] | status [--json]]
  clusterctl secrets [status [--json] | list [--source auto|waymark|lastpass] | lastpass [status|enable|disable|search [q]] | pull-lastpass <id-or-name...> [--site <s>] [--service <id>] [--category <c>] [--folder <f>] [--dry-run] [--json] | push-lastpass <site...> [--lp-folder <f>] [--dry-run] [--json] | init --sheet-id <id> [--sheet-url <url>] | set-key | set --site <name> [--also-lastpass] [--lp-folder <f>] [...] | request --site <name> [--also-lastpass] [--lp-folder <f>] [...] | encrypt-sheet | sync [node|all] | add-placeholder --site <name> [...] | sudo <node> --site <site> [--source auto|waymark|lastpass] [--timeout <ms>] -- <cmd...> | run --site <site> [--source auto|waymark|lastpass] -- <cmd...>]
  clusterctl guardian [status [--json] | run [--dry-run] [--model M] [--json] | history [--limit N] [--json] | runs [--limit N] [--json] | config [--mode auto|dry-run|off] [--grace-min N] [--model M] [--periodic-min N] [--json] | accept <nodeId> [--reason "..."] | reset <nodeId>]
  clusterctl agy [info | harness [list | use <id>] | models | usage [--refresh] [--json] | economy [status|auto|on|off] | audit [--days N] [--json] | rolling [status|sync] [--update-cli] [--json] | workspaces | sessions | ask [--workspace W] [--model M] [--mode auto|plan|safe] [--session ID] <prompt...> | queue [list | add [--workspace W] [--model M] [--mode plan|auto|safe] <prompt...> | cancel <jobId>]]
  clusterctl push [status|devices|setup --key-path <p8> --key-id <id> [--team-id T] [--bundle-id B] [--env production|sandbox]|test [--device ID] [--category AGY_SESSION|POCKET_CALL_CALLBACK]] [--json]
  clusterctl apps list [--json]
  clusterctl apps deploy <catalog-name> [--node <id>|all] [--role <role>] [--bump patch|minor|major|none] [--no-bump] [--version X.Y.Z] [--summary "..."] [--env KEY=VAL]
  clusterctl apps bump <catalog-name|all> [--bump patch|minor|major] [--version X.Y.Z] [--summary "..."]
  clusterctl apps history [app-name] [--json]
  clusterctl apps <start|stop|restart|rollback|remove> <app-name> [--node <id>|all]
  clusterctl apps env <app-name> KEY=VAL [KEY2=VAL2...] [--node <id>|all]
  clusterctl apps sync-env <app-name> <env-file> [--keys K1,K2] [--set KEY=VAL] [--node <id>|all]
  clusterctl apps tunnel <app-name> [--local-port N] [--node <id>]
  clusterctl energy [--json] | refresh | config [--host IP] [--port 1883] [--topic T] [--rate 0.16]
  clusterctl mqtt-profile [status|summary|context|events|topics|anomalies|zigbee|synthesize|sync] [--days N] [--budget compact|standard|deep] [--json]
  clusterctl graph [summary|sync [--offline]|schema|embed [--limit N] [--force]|discourse [stats|subgraphs|extract ...]|capabilities [build|list|show <ownerId>|atlas] [--mode deterministic|agy|auto] [--force] [--embed]|combos [explore|list|show <id>|benchmark|accept <id>|dismiss <id>] [--top 20] [--owner <id>] [--mode deterministic|agy]|search <query...> [--privacy P] [--budget N] [--namespace N]|export [--format json|jsonld|graphml|nquads|cypher] [--privacy P] [--namespace N] [--out FILE]|context <query...> [--privacy lan] [--budget 1200] [--namespace N]|context-sync [status|preview|run] [--dry-run] [--force] [--no-docs] [--no-sheets] [--out-dir DIR] [--json]|query [--type T] [--room R] [--host H] [--lifecycle L] [--active-only] [q]|neighbors <nodeId> [--depth N]|impact <nodeId>|actions|resolve <intent...>|run <intent...> [--dry-run] [--confirm-critical]]
  clusterctl drive [auth [--account <email>] [--port N] [--redirect-uri U] [--with-contacts] [--with-gmail] [--url-only] [--code <code_or_url>] | scan [--account <email>] [--full] [--include-waymark-fallback] [--json] | sync-phones [--no-sheet] [--json] | sync-contacts [--account <email>] [--no-sheet] [--json] | status [--json] | search <query...> [--account <email>] [--mime M] [--limit N] [--json] | report [--account <email>] [--json]]
  clusterctl blog [list [--status draft|published|all] [--json] | status [--sync] [--json] | connect <bluesky|devto|hashnode> [--handle H] [--pub-id ID] [--token T] | onboard [bluesky|devto|hashnode|all] [--email E] [--port N] [--no-browser] | publish [<targets...>] [--all-drafts] [--date YYYY-MM-DD] [--promote] [--no-crosspost] [--no-social] [--no-ping] [--no-waymark-notify] [--no-graph] [--allow-no-photo] [--kit-out DIR] [--json] | promote [<targets...>] [--latest N] [--platform P] [--force] [--no-crosspost] [--no-social] [--no-ping] [--no-waymark-notify] [--no-workbench] [--kit-out DIR] [--json] | backfill [--limit N] [--platform P] [--dry-run] [--json]]
  clusterctl video [status|list|create <topic> [--ramble "..."] [--format 16:9|9:16] [--voice ID]|voices [list|enroll <wav> --name N|test <id> <text>]|colab [status|connect|exchange-code <CODE>|render <projectId> [--gpu L4|A100|H100|T4] [--engine ltx-i2v|wan-i2v]|stop]|render <projectId> [--quality draft|final]|render-thumbnail <projectId> [--revision vN]|packaging <projectId> [--strict]|truth <projectId> [--strict]|audit <projectId> [--strict]|sniff <projectId> [--strict]|qa <projectId> [--strict]|feedback <projectId> --at <sec> --note "..."|revise <projectId>|youtube-status|youtube-default <accountId>|youtube-connect [--account ID --email E]|analytics|engage [status|config|preview|run|reply-own|history]|publish <projectId> [--account ID --privacy unlisted|private]|update-youtube <projectId> [--title T --rerender-thumbnail]|daily [status|config|research|run]|benchmark [status|config|run|report|runs|rules|refresh-rules|graph]|burner [status|start|stop|spin|config|queue|reset-project]|workbench-sync]
  clusterctl llm [status|budget [--profile hybrid|android-only|linux-only]|models|pull <preset-or-url>|start <preset-or-file> [--profile P] [--ctx N] [--force]|stop|bench]
  clusterctl browser [status|tabs|open <url> [--focus]|inspect [--tab <q>]|fill-vault --site <q> [--source auto|waymark|lastpass] [--tab <q>] [--url <u|match>] [--username-selector <css>] [--password-selector <css>] [--submit]|pause-for-human --reason "..." [--workload-id <id>] [--gate captcha|2fa|login|approval] [--tab <q>] [--wait] [--timeout-sec N]|resume <workloadId> [--note "..."]] [--json]
  clusterctl media [status|sessions|progress|targets|play [--target T] [--title N] [--file rel] [--resume auto|restart|<sec>]|control <cmd> [val]|switch-target <targetId>|eject]
  clusterctl cmd [catalog [--domain D] [--q Q] | resolve <actionId|--intent "..."> [--params '{...}'] | run <actionId|--intent "..."> [--params '{...}'] [--dry-run] [--confirm-critical] | history [--limit N] [--domain D]] [--json]
  clusterctl sound [status|speakers|discover|play [--target T] [--track ID|--preset ID|--url URL|--tone NAME]|pause|resume|stop|volume <0-100> [--target T]|mute [true|false] [--target T]|announce "<text>" [--target T] [--chime pa]|intercom [list|create <A> <B> [--name "..."]|delete <id>]|library]
  clusterctl gamepad [status|targets|route <nodeId>|mode <auto|manual>|pair [nodeId] [--timeout N]|test [targetId]|deploy [nodeId]]
  clusterctl home [overview|rooms|room <roomId>|devices [--room R] [--q Q]|control <device> <ON|OFF|TOGGLE> [--confirm-critical]|lock-all|media|wifi [status|refresh|discover|label <ip> <name> [roomId]]]
  clusterctl node-red <status|cutover-to-cluster|rollback-to-host|failover|sync-standby> [args...]
  clusterctl zigbee2mqtt <status|cutover-to-cluster|rollback-to-host|failover|sync-standby> [args...]
  clusterctl mqtt <status|cutover-to-cluster|rollback-to-host|failover|sync-standby|repoint-clients> [args...]
  clusterctl rollback [--list | --app <name> [--node <id>] | --to <git-ref> [--push-ota]]
  clusterctl pair-adb <ip:pair-port> <6-digit-code> [--node <id>]
  clusterctl upgrade-bridge [--serial SERIAL] [--node-id <id>]
  clusterctl exec <node> <command...>
  clusterctl broadcast [--role <role>] [--include-endpoints] <command...>
  clusterctl dispatch [--role <role>] <command...>
  clusterctl service <node> <name> <start|stop|restart|enable|disable|status>
  clusterctl logs <node> <service> [--lines N]
  clusterctl deploy <node|all> <local-dir> <app-name> --cmd "<start-cmd>" [--port N] [--npm] [--pip]
  clusterctl update [--node <id> | --all] [--role <role>] [--include-endpoints] [--components all|agent,mdns,boot,watchdog,bridge,apt,apps] [--continue-on-error]
  clusterctl hardware <node> <locate|torch|vibrate|tts|camera|sensors|wifi-scan|tailscale> [json]
  clusterctl android <node> <info|apps|launch|ui-tree|ui-click|ui-tap|ui-swipe|ui-text|ui-action|update-status|open-install-settings|reboot> [arg-or-json]
  clusterctl bt <node> <peers|inbox|scan|ping|send|relay> [arg-or-json]
  clusterctl e2e [status [--json] [--nodes a,b] [--phones-only] | setup [--nodes a,b] [--force] [--json] | run [--repo DIR] [--phones-only] [--e2e-only] [--nodes a,b] [--workers N] [--local-workers N] [--max-temp C] [--min-ram-mb MB] [--changed] [--grep PAT] [--no-merge] [--json] [specs...]]
  clusterctl test [--filter <substr>] [--jobs N] [--json]
  clusterctl audit [--gates] [--json]
  clusterctl smoke [--filter <app>]
  clusterctl eval [run|compare|report|scenarios|promote] [args...]
  clusterctl twin [sync|review|playbook|predict|eval|status|mode|calibration|export-lora|install-hooks] [args...]
  clusterctl voice-pack [build|status|inspect|rewrite] [args...]
  clusterctl civic [status|init|reps|topics|campaigns|stance|digest|prepare|history|install] [args...]
  clusterctl scaffold <app-name> --port <PORT> [--display "..."] [--accent "#hex"] [--dry-run]
  clusterctl dashboard [--port 9090] [--host 127.0.0.1]
`);
}

function parseJsonArg(raw, fallback = {}) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args[0] === "-h" || args[0] === "--help") {
    printUsage();
    return;
  }

  const cmd = args[0];
  const rest = args.slice(1);

  if (cmd === "nodes") {
    const inv = loadInventory();
    console.log(JSON.stringify(inv, null, 2));
    return;
  }

  if (cmd === "node-class") {
    const [targetId, targetClass] = rest;
    if (!targetId || !["endpoint", "worker"].includes(String(targetClass || "").toLowerCase())) {
      throw new Error("Usage: clusterctl node-class <nodeId> <endpoint|worker>");
    }
    const existing = getNode(targetId);
    const updatedFields = applyNodeClassDefaults(existing, targetClass);
    upsertNode({ id: existing.id, ...updatedFields });
    const syncRes = await syncCluster({ logger: (msg) => console.error(msg) });
    console.log(
      JSON.stringify(
        {
          ok: true,
          nodeId: existing.id,
          ...updatedFields,
          synced: Boolean(syncRes && syncRes.syncedNodes),
          asleepEndpoints: (syncRes && syncRes.asleepEndpoints && syncRes.asleepEndpoints.length) || 0,
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "status") {
    const asJson = rest.includes("--json");
    const fleet = await getFleetStatus();
    if (asJson) {
      console.log(JSON.stringify(fleet, null, 2));
      return;
    }
    const headCounts =
      fleet.endpointNodes > 0
        ? `${fleet.onlineWorkerNodes}/${fleet.workerNodes} cloud online · ${fleet.activeEndpoints}/${fleet.endpointNodes} endpoints active (${fleet.asleepEndpoints} asleep)`
        : `${fleet.onlineNodes}/${fleet.totalNodes} online`;
    console.log(
      `Cluster: ${headCounts} | Cores: ${fleet.totalCores} | RAM avail: ${fleet.availRamMB}/${fleet.totalRamMB} MB`
    );
    console.log("NODE                 STATUS   VIA               TAILSCALE        LAN IP          BATT        PLATFORM/CAPS");
    for (const n of fleet.nodes) {
      const s = n.status || {};
      const endpoint = Boolean(n.isEndpoint || isUserEndpoint(n.inventory || s));
      const st = endpoint ? (n.online ? "ACTIVE" : "ASLEEP") : n.online ? "ONLINE" : "OFFLINE";
      const via = n.online ? (n.relayNode ? `bt:${n.relayNode}` : n.via) : "-";
      const ts = (s.tailscaleIp || n.inventory.tailscaleIp || "-").padEnd(16);
      const lan = (s.lanIp || n.inventory.lanIp || "-").padEnd(15);
      let battStr = "-";
      if (s.battery && typeof s.battery.percentage === "number") {
        const tempPart = s.battery.temperature != null ? ` ${s.battery.temperature}C` : "";
        battStr = `${s.battery.percentage}%${tempPart}`;
      } else if (s.battery && s.battery.status === "AC_POWER") {
        battStr = "AC";
      }
      const batt = battStr.padEnd(11);
      const platform = s.platform || n.inventory.platform || "android";
      let infoCol = platform;
      if (platform === "android") {
        let br = "down";
        if (s.bridge && s.bridge.available) {
          const ver = String(s.bridge.version || "?");
          const parts = ver.split(".").map((num) => parseInt(num, 10) || 0);
          const isV11Plus =
            Number(s.bridge.versionCode || 0) >= 3 ||
            parts[0] > 1 ||
            (parts[0] === 1 && (parts[1] || 0) >= 1);
          const otaTag =
            s.bridge.silentSelfUpdateReady || s.bridge.isDeviceOwner
              ? "OTA:silent"
              : s.bridge.canRequestPackageInstalls
                ? "OTA:1-tap"
                : isV11Plus
                  ? "OTA:perm"
                  : "legacy";
          br = `v${ver} [${otaTag}] (bt:${s.btPeerCount || 0})`;
        } else if (endpoint && !n.online) {
          br = "sleep";
        }
        infoCol = `android/${br}`;
      } else {
        const caps = (Array.isArray(s.capabilities) ? s.capabilities : n.inventory.capabilities || []).filter(
          (c) => !["systemd", "node", "git", "python3"].includes(c)
        );
        infoCol = caps.length ? `${platform}/${caps.join("+")}` : platform;
      }
      if (endpoint) infoCol += " [endpoint]";
      console.log(
        `${n.nodeId.padEnd(20)} ${st.padEnd(8)} ${String(via).padEnd(17)} ${ts} ${lan} ${batt} ${infoCol}`
      );
      if (!n.online && !endpoint && n.error) console.log(`  error: ${n.error}`);
    }
    return;
  }

  if (cmd === "balance") {
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : "status";
    const asJson = rest.includes("--json");
    const apply = rest.includes("--apply") || (sub === "run" && !rest.includes("--dry-run"));
    const forceRotate = rest.includes("--rotate");
    const policy = {};
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "--max-carriers" && rest[i + 1]) policy.maxActiveCarriers = parseInt(rest[++i], 10);
      else if (rest[i] === "--min-carriers" && rest[i + 1]) policy.minActiveCarriers = parseInt(rest[++i], 10);
    }
    const res = await runBatteryBalance({
      apply,
      forceRotate,
      policy,
      logger: (msg) => {
        if (!asJson) console.log(msg);
      },
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `Battery Balancer (${res.applied ? "APPLIED" : "DRY-RUN"}): ${res.summary.activeCarriers} active, ${res.summary.restingNodes} resting, ${res.summary.criticalNodes} critical`
      );
      for (const c of res.activeCarriers) {
        console.log(`  [CARRIER]  ${c.nodeId.padEnd(20)} bat=${c.batteryPct ?? "?"}% temp=${c.batteryTempC ?? "?"}C (${c.reason})`);
      }
      for (const r of res.restingNodes) {
        console.log(`  [RESTING]  ${r.nodeId.padEnd(20)} bat=${r.batteryPct ?? "?"}% temp=${r.batteryTempC ?? "?"}C (${r.reason})`);
      }
      for (const k of res.criticalNodes) {
        console.log(`  [CRITICAL] ${k.nodeId.padEnd(20)} bat=${k.batteryPct ?? "?"}% temp=${k.batteryTempC ?? "?"}C (${k.reason})`);
      }
      if (!res.applied && res.actions.length > 0) {
        console.log(`Planned actions: ${res.summary.enableCount} enable, ${res.summary.disableCount} disable (pass --apply or 'balance run' to execute)`);
      }
      for (const w of res.warnings || []) {
        console.log(`  [WARN] ${w.message}`);
      }
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "exec") {
    const [nodeId, ...cmdParts] = rest;
    if (!nodeId || !cmdParts.length) throw new Error("Usage: clusterctl exec <node> <command...>");
    const command = cmdParts.join(" ");
    const r = await nodeRequest(nodeId, "POST", "/api/exec", { command }, { timeoutMs: 65000 });
    if (r.data.stdout) process.stdout.write(r.data.stdout);
    if (r.data.stderr) process.stderr.write(r.data.stderr);
    if (r.data.exitCode !== 0) process.exit(r.data.exitCode || 1);
    return;
  }

  if (cmd === "broadcast") {
    let role = null;
    let includeEndpoints = false;
    const parts = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--role" && rest[i + 1]) {
        role = rest[++i];
      } else if (rest[i] === "--include-endpoints") {
        includeEndpoints = true;
      } else {
        parts.push(rest[i]);
      }
    }
    if (!parts.length) throw new Error("Usage: clusterctl broadcast [--role <role>] [--include-endpoints] <command...>");
    const res = await broadcastCommand(parts.join(" "), { role, includeEndpoints });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "dispatch") {
    let role = null;
    const parts = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--role" && rest[i + 1]) {
        role = rest[++i];
      } else {
        parts.push(rest[i]);
      }
    }
    if (!parts.length) throw new Error("Usage: clusterctl dispatch [--role <role>] <command...>");
    const res = await dispatchWorkload(parts.join(" "), { role });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "service") {
    const [nodeId, svcName, action] = rest;
    if (!nodeId || !svcName || !action) {
      throw new Error("Usage: clusterctl service <node> <name> <start|stop|restart|enable|disable|status>");
    }
    const r = await nodeRequest(
      nodeId,
      "POST",
      `/api/services/${encodeURIComponent(svcName)}/${encodeURIComponent(action)}`,
      {}
    );
    console.log(JSON.stringify(r.data, null, 2));
    if (!r.ok) process.exit(1);
    return;
  }

  if (cmd === "logs") {
    const nodeId = rest[0];
    const svcName = rest[1];
    let lines = 100;
    const idx = rest.indexOf("--lines");
    if (idx >= 0 && rest[idx + 1]) lines = parseInt(rest[idx + 1], 10) || 100;
    if (!nodeId || !svcName) throw new Error("Usage: clusterctl logs <node> <service> [--lines N]");
    const r = await nodeRequest(
      nodeId,
      "GET",
      `/api/services/${encodeURIComponent(svcName)}/logs?lines=${lines}`
    );
    if (r.data && typeof r.data.lines === "string") console.log(r.data.lines);
    else console.log(JSON.stringify(r.data, null, 2));
    return;
  }

  if (cmd === "deploy") {
    const [target, localDir, appName, ...flags] = rest;
    if (!target || !localDir || !appName) {
      throw new Error('Usage: clusterctl deploy <node|all> <local-dir> <app-name> --cmd "<start-cmd>"');
    }
    let command = "";
    let port = null;
    let npmInstall = false;
    let pipInstall = false;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === "--cmd" && flags[i + 1]) command = flags[++i];
      else if (flags[i] === "--port" && flags[i + 1]) port = parseInt(flags[++i], 10);
      else if (flags[i] === "--npm") npmInstall = true;
      else if (flags[i] === "--pip") pipInstall = true;
    }
    if (!command) throw new Error("Missing --cmd '<start-cmd>'");
    const res = await deployDirectoryToNodes({
      target,
      localDir,
      appName,
      command,
      port,
      npmInstall,
      pipInstall,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "update") {
    let nodeId = "all";
    let role = null;
    let includeEndpoints = false;
    let components = ["all"];
    let continueOnError = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--node" && rest[i + 1]) nodeId = rest[++i];
      else if (rest[i] === "--all") nodeId = "all";
      else if (rest[i] === "--role" && rest[i + 1]) role = rest[++i];
      else if (rest[i] === "--include-endpoints") includeEndpoints = true;
      else if (rest[i] === "--components" && rest[i + 1]) {
        components = rest[++i].split(",").map((s) => s.trim()).filter(Boolean);
      } else if (rest[i] === "--continue-on-error") continueOnError = true;
    }
    const res = await updateCluster({
      nodeId,
      role,
      includeEndpoints,
      components,
      continueOnError,
      logger: (msg) => console.error(msg),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "hardware") {
    const [nodeId, action, rawArg] = rest;
    if (!nodeId || !action) throw new Error("Usage: clusterctl hardware <node> <action> [json]");
    let body = parseJsonArg(rawArg, {});
    if (body === null) {
      body = action === "tts" ? { text: rawArg } : action === "locate" ? { text: rawArg } : {};
    }
    const r = await nodeRequest(nodeId, "POST", `/api/hardware/${encodeURIComponent(action)}`, body);
    console.log(JSON.stringify(r.data, null, 2));
    if (!r.ok) process.exit(1);
    return;
  }

  if (cmd === "android") {
    const [nodeId, action, rawArg] = rest;
    if (!nodeId || !action) throw new Error("Usage: clusterctl android <node> <action> [arg-or-json]");
    let method = "POST";
    let apiPath = "";
    let body = null;
    const parsed = parseJsonArg(rawArg, null);

    if (action === "info") {
      method = "GET";
      apiPath = "/api/android/info";
    } else if (action === "apps") {
      method = "GET";
      apiPath = "/api/android/apps";
    } else if (action === "launch") {
      apiPath = "/api/android/apps/launch";
      body = parsed || { packageName: rawArg };
    } else if (action === "ui-tree") {
      method = "GET";
      apiPath = "/api/android/ui/tree";
    } else if (action === "ui-click") {
      apiPath = "/api/android/ui/click";
      body = parsed || { text: rawArg };
    } else if (action === "ui-tap") {
      apiPath = "/api/android/ui/tap";
      body = parsed || {};
    } else if (action === "ui-swipe") {
      apiPath = "/api/android/ui/swipe";
      body = parsed || {};
    } else if (action === "ui-text") {
      apiPath = "/api/android/ui/text";
      body = parsed || { text: rawArg };
    } else if (action === "ui-action") {
      apiPath = "/api/android/ui/action";
      body = parsed || { action: rawArg };
    } else if (action === "update-status") {
      method = "GET";
      apiPath = "/api/android/update/status";
    } else if (action === "open-install-settings") {
      method = "POST";
      apiPath = "/api/android/update/open-install-settings";
      body = {};
    } else if (action === "reboot") {
      apiPath = "/api/android/admin/reboot";
      body = {};
    } else {
      throw new Error(`Unknown android action '${action}'`);
    }

    const r = await nodeRequest(nodeId, method, apiPath, body);
    console.log(JSON.stringify(r.data, null, 2));
    if (!r.ok) process.exit(1);
    return;
  }

  if (cmd === "bt") {
    const [nodeId, action, rawArg] = rest;
    if (!nodeId || !action) throw new Error("Usage: clusterctl bt <node> <peers|inbox|scan|ping|send|relay> [arg-or-json]");
    const parsed = parseJsonArg(rawArg, null);
    let method = "GET";
    let apiPath = `/api/bt/${encodeURIComponent(action)}`;
    let body = null;
    if (action === "scan" || action === "ping" || action === "send" || action === "relay") {
      method = "POST";
      body = parsed || (rawArg ? { target: rawArg } : {});
    }
    const r = await nodeRequest(nodeId, method, apiPath, body, { timeoutMs: 25000 });
    console.log(JSON.stringify(r.data, null, 2));
    if (!r.ok) process.exit(1);
    return;
  }

  if (cmd === "preflight") {
    const script = path.join(REPO_ROOT, "scripts", "preflight-device.sh");
    const out = execFileSync(script, rest, { stdio: "inherit" });
    return out;
  }

  if (cmd === "scrub") {
    const script = path.join(REPO_ROOT, "scripts", "scrub-device.sh");
    const out = execFileSync(script, rest, { stdio: "inherit" });
    return out;
  }

  if (cmd === "upgrade-bridge") {
    const script = path.join(REPO_ROOT, "scripts", "upgrade-bridge-usb.sh");
    execFileSync(script, rest, { stdio: "inherit" });
    return;
  }

  if (cmd === "sync") {
    const res = await syncCluster({ logger: (m) => console.error(m) });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "doctor") {
    const fix = rest.includes("--fix");
    const asJson = rest.includes("--json");
    let nodeId = null;
    const idx = rest.indexOf("--node");
    if (idx >= 0 && rest[idx + 1]) nodeId = rest[idx + 1];

    const res = await runDoctor({
      fix,
      nodeId,
      logger: (m) => console.error(m),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `Doctor: healthy=${res.healthy} | HA VIP=${res.haVipIp || "unresolved"} (overviewOk=${res.haOverviewOk})`
      );
      for (const n of res.nodeReports) {
        if (n.online) {
          console.log(
            `  ${n.nodeId}: ONLINE via ${n.via} | agent=v${n.agentVersion} | bridge=v${n.bridgeVersion || "?"} | bt=${n.btRunning ? "on" : "off"} (${n.btPeerCount} peers)`
          );
        } else {
          console.log(`  ${n.nodeId}: OFFLINE (${n.error})`);
        }
      }
      if (res.actionsTaken.length) {
        console.log("Actions taken:");
        for (const a of res.actionsTaken) console.log(`  - ${a}`);
      }
      if (res.issues.length) {
        console.log("Remaining issues:");
        for (const i of res.issues) console.log(`  [${i.severity}] ${i.nodeId} ${i.code}: ${i.detail}`);
      }
      if (res.remainingManualActions.length) {
        console.log("Manual actions:");
        for (const m of res.remainingManualActions) console.log(`  - ${m}`);
      }
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "verify") {
    const bt = rest.includes("--bt");
    const failover = rest.includes("--failover");
    const checkGit = !rest.includes("--no-git");
    const asJson = rest.includes("--json");

    const res = await verifyCluster({
      bt,
      failover,
      checkGit,
      logger: (m) => console.error(m),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      for (const c of res.checks) {
        const tag = c.skipped ? "SKIP" : c.ok ? "PASS" : "FAIL";
        const info = c.ok ? JSON.stringify(c.detail) : c.error;
        console.log(`[${tag}] ${c.name} (${c.ms}ms) ${info}`);
      }
      console.log(`Summary: ${res.passed} passed, ${res.failed} failed, ${res.skipped} skipped`);
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "apps") {
    const sub = rest[0] || "list";
    const asJson = rest.includes("--json");
    let target = "all";
    let role = null;
    const nodeIdx = rest.indexOf("--node");
    if (nodeIdx >= 0 && rest[nodeIdx + 1]) target = rest[nodeIdx + 1];
    const roleIdx = rest.indexOf("--role");
    if (roleIdx >= 0 && rest[roleIdx + 1]) role = rest[roleIdx + 1];

    if (sub === "list") {
      const data = await listClusterApps();
      if (asJson) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      console.log(`Hosted Apps (HA VIP: http://${data.haHostname}:8080 | servedBy=${data.servedBy})`);
      console.log("APP                   RUNTIME VER     PORT   HEALTH   URL                              HOST / NODES");
      for (const a of data.apps || []) {
        const health = `${a.healthyInstances}/${a.totalInstances}`;
        const runtime = a.system ? "core" : a.runtime === "docker" ? "docker" : "runit";
        const hostCol = a.hostname || (Array.isArray(a.instances) ? a.instances.map((i) => i.nodeId).filter(Boolean).join(",") : "") || "-";
        console.log(
          `${String(a.name).padEnd(21)} ${runtime.padEnd(7)} ${String(a.version || "-").padEnd(7)} ${String(a.port || "-").padEnd(6)} ${health.padEnd(8)} ${String(a.url || "-").padEnd(32)} ${hostCol}`
        );
      }
      return;
    }
    if (sub === "deploy") {
      const appName = rest[1];
      if (!appName) {
        throw new Error(
          "Usage: clusterctl apps deploy <catalog-name> [--node <id>|all] [--role <role>] [--bump patch|minor|major|none] [--no-bump] [--version X.Y.Z] [--env KEY=VAL]"
        );
      }
      const envOverrides = {};
      let bump = "patch";
      let noBump = false;
      let explicitVersion = null;
      let summary = null;
      for (let i = 2; i < rest.length; i += 1) {
        if (rest[i] === "--env" && rest[i + 1]) {
          const kv = rest[++i];
          const eq = kv.indexOf("=");
          if (eq > 0) envOverrides[kv.slice(0, eq)] = kv.slice(eq + 1);
        } else if (rest[i] === "--bump" && rest[i + 1]) {
          bump = rest[++i];
        } else if (rest[i] === "--no-bump") {
          noBump = true;
        } else if (rest[i] === "--version" && rest[i + 1]) {
          explicitVersion = rest[++i];
        } else if (rest[i] === "--summary" && rest[i + 1]) {
          summary = rest[++i];
        }
      }
      const res = await deployCatalogApp(appName, {
        target,
        role,
        envOverrides,
        bump,
        noBump,
        version: explicitVersion,
        summary,
        logger: (m) => console.error(m),
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.results || res.results.some((r) => !r.ok)) process.exit(1);
      return;
    }
    if (sub === "bump") {
      const appName = rest[1];
      if (!appName) throw new Error("Usage: clusterctl apps bump <catalog-name|all> [--bump patch|minor|major] [--version X.Y.Z] [--summary \"...\"]");
      let bump = "patch";
      let explicitVersion = null;
      let summary = null;
      for (let i = 2; i < rest.length; i += 1) {
        if (rest[i] === "--bump" && rest[i + 1]) bump = rest[++i];
        else if (rest[i] === "--version" && rest[i + 1]) explicitVersion = rest[++i];
        else if (rest[i] === "--summary" && rest[i + 1]) summary = rest[++i];
      }
      const names = appName === "all" ? Object.keys(loadCatalog().apps || {}) : [appName];
      const results = names.map((n) => bumpAppVersion(n, { bump, version: explicitVersion, summary }));
      console.log(JSON.stringify(names.length === 1 ? results[0] : { ok: true, results }, null, 2));
      return;
    }
    if (sub === "history") {
      const targetApp = rest[1] && !rest[1].startsWith("-") ? rest[1] : null;
      const history = loadVersionHistory();
      if (asJson) {
        if (targetApp) {
          console.log(JSON.stringify(history.apps[targetApp] || history.core[targetApp] || null, null, 2));
        } else {
          console.log(JSON.stringify(history, null, 2));
        }
        return;
      }
      const sections = targetApp
        ? [[targetApp, history.apps[targetApp] || history.core[targetApp]]]
        : [...Object.entries(history.core || {}), ...Object.entries(history.apps || {})];
      for (const [name, info] of sections) {
        if (!info) continue;
        console.log(`${name} (current: v${info.currentVersion || "?"})`);
        for (const r of info.releases || []) {
          console.log(`  - v${r.version} [${r.date || "?"}] ${r.commit ? `(${r.commit}) ` : ""}${r.summary || ""}`);
        }
      }
      return;
    }
    if (sub === "env") {
      const appName = rest[1];
      if (!appName) throw new Error("Usage: clusterctl apps env <app-name> KEY=VAL [...] [--node <id>|all] [--role <role>]");
      const envObj = {};
      for (let i = 2; i < rest.length; i += 1) {
        if (rest[i] === "--node" || rest[i] === "--role") {
          i += 1;
          continue;
        }
        const eq = rest[i].indexOf("=");
        if (eq > 0) envObj[rest[i].slice(0, eq)] = rest[i].slice(eq + 1);
      }
      const res = await setAppEnv(appName, envObj, { target, role, restart: true });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }
    if (sub === "sync-env") {
      const appName = rest[1];
      const envFile = rest[2];
      if (!appName || !envFile) {
        throw new Error("Usage: clusterctl apps sync-env <app-name> <env-file> [--keys K1,K2] [--set KEY=VAL] [--node <id>|all]");
      }
      let keys = null;
      const overrides = {};
      for (let i = 3; i < rest.length; i += 1) {
        if (rest[i] === "--keys" && rest[i + 1]) {
          keys = rest[++i].split(",").map((s) => s.trim()).filter(Boolean);
        } else if (rest[i] === "--set" && rest[i + 1]) {
          const kv = rest[++i];
          const eq = kv.indexOf("=");
          if (eq > 0) overrides[kv.slice(0, eq)] = kv.slice(eq + 1);
        } else if (rest[i] === "--node") {
          i += 1;
        }
      }
      const res = await syncEnvFileToApp(appName, envFile, { keys, overrides, target, restart: true });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }
    if (sub === "tunnel") {
      const appName = rest[1];
      if (!appName) throw new Error("Usage: clusterctl apps tunnel <app-name> [--local-port N] [--node <id>]");
      const catalog = loadCatalog().apps || {};
      const spec = catalog[appName] || {};
      let remotePort = spec.port || null;
      let basePath = spec.basePath || spec.routePrefix || "";
      if (!remotePort) {
        const list = await listClusterApps().catch(() => ({ apps: [] }));
        const found = (list.apps || []).find((a) => a.name === appName);
        if (found) {
          remotePort = found.port;
          basePath = found.basePath || found.routePrefix || "";
        }
      }
      if (!remotePort) throw new Error(`Unable to determine port for app '${appName}'`);
      let localPort = remotePort;
      const lpIdx = rest.indexOf("--local-port");
      if (lpIdx >= 0 && rest[lpIdx + 1]) localPort = parseInt(rest[lpIdx + 1], 10) || remotePort;
      const inv = loadInventory();
      const targetNode = target && target !== "all" ? getNode(target) : (inv.nodes || [])[0];
      if (!targetNode) throw new Error("No target node available in inventory/nodes.json");
      const sshInfo = await resolveSshTarget(targetNode);
      console.error(`[tunnel] Forwarding http://localhost:${localPort}${basePath || ""}/ -> ${targetNode.id} (127.0.0.1:${remotePort}) via SSH...`);
      console.error("[tunnel] Press Ctrl+C to close.");
      const res = spawnSync(
        "ssh",
        ["-N", "-o", "ExitOnForwardFailure=yes", "-L", `${localPort}:127.0.0.1:${remotePort}`, "-p", String(sshInfo.port), sshInfo.target],
        { stdio: "inherit" }
      );
      if (res.status && res.status !== 0) process.exit(res.status);
      return;
    }
    if (["start", "stop", "restart", "rollback", "remove"].includes(sub)) {
      const appName = rest[1];
      if (!appName) throw new Error(`Usage: clusterctl apps ${sub} <app-name> [--node <id>|all]`);
      const res = await appAction(appName, sub, {
        target,
        purgeFiles: rest.includes("--purge"),
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }
    throw new Error(`Unknown apps subcommand '${sub}'`);
  }

  if (cmd === "energy") {
    const sub = rest[0] || "status";
    const asJson = rest.includes("--json");
    if (sub === "refresh") {
      const { getClusterConfig, loadInventory } = require("./lib/cluster");
      const tok = getClusterConfig().clusterToken;
      try {
        const res = await fetch("http://pocket-cloud.local:8080/api/energy/refresh", {
          method: "POST",
          headers: { "X-Cluster-Token": tok },
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          console.log(JSON.stringify(await res.json(), null, 2));
          return;
        }
      } catch {}
      const first = (loadInventory().nodes || [])[0];
      if (!first) throw new Error("No nodes available");
      const r = await nodeRequest(first, "POST", "/api/energy/refresh", {}, { timeoutMs: 10000 });
      console.log(JSON.stringify(r.data, null, 2));
      return;
    }
    if (sub === "config") {
      const patch = {};
      for (let i = 1; i < rest.length; i += 1) {
        if (rest[i] === "--host" && rest[i + 1]) patch.host = rest[++i];
        else if (rest[i] === "--port" && rest[i + 1]) patch.port = parseInt(rest[++i], 10);
        else if (rest[i] === "--topic" && rest[i + 1]) patch.topic = rest[++i];
        else if (rest[i] === "--rate" && rest[i + 1]) patch.ratePerKwh = parseFloat(rest[++i]);
      }
      const { loadInventory } = require("./lib/cluster");
      const nodes = loadInventory().nodes || [];
      const results = [];
      for (const n of nodes) {
        try {
          const r = await nodeRequest(n, "POST", "/api/energy/config", patch);
          results.push({ nodeId: n.id, ok: r.ok, broker: r.data && r.data.broker, topic: r.data && r.data.topic });
        } catch (err) {
          results.push({ nodeId: n.id, ok: false, error: err.message });
        }
      }
      console.log(JSON.stringify({ ok: results.every((x) => x.ok), results }, null, 2));
      return;
    }

    const r = await fetch("http://pocket-cloud.local:8080/api/energy", { signal: AbortSignal.timeout(5000) });
    const data = await r.json();
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const c = data.current || {};
    const st = data.stats || {};
    console.log(
      `Cluster Power (${data.broker} ${data.topic}) | connected=${data.connected} outlet=${c.state || "?"} availability=${data.availability || "?"}`
    );
    console.log(
      `Power: ${c.power ?? "?"} W | Voltage: ${c.voltage ?? "?"} V | Current: ${c.current ?? "?"} A | PF: ${c.power_factor ?? "?"} | Total: ${c.energy ?? "?"} kWh`
    );
    console.log(
      `Avg: ${st.avgPowerW ?? "?"} W (min ${st.minPowerW ?? "?"}, max ${st.maxPowerW ?? "?"}) | Est: ${st.estDailyKwh ?? "?"} kWh/day ($${st.estDailyCostUsd ?? "?"}/day, $${st.estMonthlyCostUsd ?? "?"}/mo)`
    );
    return;
  }

  if (cmd === "mqtt-profile") {
    const { localHasTailscale } = require("./lib/cluster");
    const { clusterToken } = getClusterConfig();
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : "summary";
    const asJson = rest.includes("--json");
    let days = 7;
    let budget = "standard";
    let limit = 40;
    let room = "";
    let device = "";
    let q = "";
    let model = null;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "--days" && rest[i + 1]) days = parseInt(rest[++i], 10) || 7;
      else if (rest[i] === "--budget" && rest[i + 1]) budget = rest[++i];
      else if (rest[i] === "--limit" && rest[i + 1]) limit = parseInt(rest[++i], 10) || 40;
      else if (rest[i] === "--room" && rest[i + 1]) room = rest[++i];
      else if (rest[i] === "--device" && rest[i + 1]) device = rest[++i];
      else if (rest[i] === "--q" && rest[i + 1]) q = rest[++i];
      else if (rest[i] === "--model" && rest[i + 1]) model = rest[++i];
    }

    const callProfiler = async (apiRelPath, { method = "GET", body = null, timeoutMs = 8000 } = {}) => {
      const headers = {};
      if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
      if (body !== null) headers["Content-Type"] = "application/json";
      const tryFetch = async (url, tMs) => {
        const r = await fetch(url, {
          method,
          headers,
          body: body !== null ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(tMs),
        });
        if (!r.ok && r.status >= 500) throw new Error(`HTTP ${r.status}`);
        const ct = String(r.headers.get("content-type") || "");
        const txt = await r.text();
        return ct.includes("application/json") ? JSON.parse(txt) : txt;
      };
      try {
        return await tryFetch(`http://pocket-cloud.local:8080/mqtt-profiler${apiRelPath}`, timeoutMs);
      } catch {}
      const onTs = localHasTailscale();
      const webNodes = (loadInventory().nodes || []).filter(
        (n) => !Array.isArray(n.roles) || !n.roles.length || n.roles.includes("web")
      );
      for (const n of webNodes) {
        const hosts = onTs ? [n.tailscaleIp, n.lanIp, n.mdnsHost] : [n.lanIp, n.mdnsHost, n.tailscaleIp];
        for (const h of hosts.filter(Boolean)) {
          try {
            return await tryFetch(`http://${h}:3200/mqtt-profiler${apiRelPath}`, Math.min(timeoutMs, 5000));
          } catch {}
        }
      }
      throw new Error("mqtt-profiler is unreachable on pocket-cloud.local and all web nodes");
    };

    if (sub === "status") {
      const data = await callProfiler("/api/health");
      if (asJson) return console.log(JSON.stringify(data, null, 2));
      const mq = data.mqtt || {};
      console.log(
        `MQTT Profiler v${data.version} | node=${data.nodeId} | connected=${mq.connected} (${mq.host}:${mq.port}) | readOnly=${mq.readOnly}`
      );
      console.log(
        `Captured: ${data.totalMessages} seen (${data.rawMessageCount} raw, ${data.semanticEventCount} semantic, ${data.uniqueTopics} topics) | DB: ${data.dbSizeMB} MB`
      );
      return;
    }
    if (sub === "embed") {
      const { standards } = require("../shared/knowledge-graph");
      const { createLocalAiClient } = require("../shared/app-kit");
      let limit = 1500;
      const force = subArgs.includes("--force");
      for (let i = 0; i < subArgs.length; i++) {
        if (subArgs[i] === "--limit" && subArgs[i + 1]) limit = Math.max(1, parseInt(subArgs[++i], 10) || 1500);
      }
      store.ensureLoaded();
      const out = await standards.semantic.embedGraphNodes(store, createLocalAiClient(), { limit, force });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (sub === "search") {
      const { standards } = require("../shared/knowledge-graph");
      const { createLocalAiClient } = require("../shared/app-kit");
      let privacyMax = "lan";
      let tokenBudget = 800;
      let namespaces = null;
      const qParts = [];
      for (let i = 0; i < subArgs.length; i++) {
        if (subArgs[i] === "--privacy" && subArgs[i + 1]) privacyMax = subArgs[++i];
        else if (subArgs[i] === "--budget" && subArgs[i + 1]) tokenBudget = Math.max(100, parseInt(subArgs[++i], 10) || 800);
        else if (subArgs[i] === "--namespace" && subArgs[i + 1]) namespaces = subArgs[++i].split(",").map((s) => s.trim()).filter(Boolean);
        else if (subArgs[i] !== "--json") qParts.push(subArgs[i]);
      }
      const queryText = qParts.join(" ").trim();
      if (!queryText) throw new Error("Usage: clusterctl graph search <query...> [--privacy P] [--budget N] [--namespace N]");
      store.ensureLoaded();
      const res = await standards.semantic.semanticContextSearch(store, queryText, {
        localAi: createLocalAiClient(),
        privacyMax,
        namespaces,
        tokenBudget,
        surface: "cli-search",
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "context") {
      if (asJson) {
        const data = await callProfiler(`/api/profile/ai-context?days=${days}&budget=${encodeURIComponent(budget)}&format=json`);
        return console.log(JSON.stringify(data, null, 2));
      }
      const md = await callProfiler(`/api/profile/ai-context?days=${days}&budget=${encodeURIComponent(budget)}&format=markdown`);
      process.stdout.write(typeof md === "string" ? md : JSON.stringify(md, null, 2) + "\n");
      return;
    }
    if (sub === "events") {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (room) qs.set("room", room);
      if (device) qs.set("device", device);
      if (q) qs.set("q", q);
      const data = await callProfiler(`/api/events?${qs.toString()}`);
      if (asJson) return console.log(JSON.stringify(data, null, 2));
      console.log(`Semantic Events (${data.total} total, showing ${(data.items || []).length}):`);
      for (const ev of data.items || []) {
        console.log(`- [${new Date(ev.ts).toISOString()}] (${ev.actor_guess}) ${ev.summary}`);
      }
      return;
    }
    if (sub === "topics") {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (q) qs.set("q", q);
      const data = await callProfiler(`/api/topics?${qs.toString()}`);
      if (asJson) return console.log(JSON.stringify(data, null, 2));
      for (const t of data.items || []) {
        console.log(`- ${t.topic.padEnd(48)} ${String(t.traffic_class).padEnd(14)} count=${t.total_count} ret=${t.retained_count}`);
      }
      return;
    }
    if (sub === "anomalies") {
      const data = await callProfiler(`/api/profile?days=${days}`);
      const p = data.profile || {};
      if (asJson) return console.log(JSON.stringify({ automationOpportunities: p.automationOpportunities, devices: p.devices }, null, 2));
      for (const o of p.automationOpportunities || []) {
        console.log(`- [${o.priority}] ${o.title}: ${o.detail}`);
      }
      if (!p.automationOpportunities || !p.automationOpportunities.length) console.log("No anomalies or automation opportunities flagged yet.");
      return;
    }
    if (sub === "zigbee") {
      const data = await callProfiler("/api/zigbee/monitor");
      if (asJson) return console.log(JSON.stringify(data, null, 2));
      const m = data.monitor || {};
      const sc = m.scorecard || {};
      const diag = m.diagnosis || {};
      const inf = m.infra || {};
      const http = inf.http || {};
      console.log(
        `Zigbee 24/7 Monitor | status=${m.status || "?"} | bottleneck=${diag.bottleneck || "?"} | buckets=${m.bucketCount || 0}/${m.targetBuckets || 96}`
      );
      console.log(`Diagnosis: ${diag.summary || "-"}`);
      console.log(
        `Latency: Button->Node-RED p50=${sc.p50NodeRedMs ?? "-"}ms | Zigbee RF p50=${sc.p50RfMs ?? "-"}ms p95=${sc.p95RfMs ?? "-"}ms | Total E2E p50=${sc.p50E2eMs ?? "-"}ms max=${sc.maxE2eMs ?? "-"}ms`
      );
      console.log(
        `SLA: cmds=${sc.cmdOk ?? 0}/${sc.cmdTotal ?? 0} (${sc.cmdSuccessRatePct ?? 100}%), slow=${sc.slowCmdCount ?? 0} | 24h Z2M err=${sc.z2mErrors24h ?? 0}, warn=${sc.z2mWarnings24h ?? 0}, rejoins=${sc.rejoins24h ?? 0}`
      );
      console.log(
        `Infra: mqtt=${inf.mqttConnected} (${inf.mqttHost}:${inf.mqttPort}) | bridge=${inf.bridgeState} | HTTP z2m=${http.z2m ?? "-"} nr=${http.nodered ?? "-"} ha=${http.ha ?? "-"}`
      );
      for (const f of diag.findings || []) console.log(`  * ${f}`);
      return;
    }
    if (sub === "synthesize") {
      const data = await callProfiler("/api/ai/synthesize", {
        method: "POST",
        body: { days, model },
        timeoutMs: 20000,
      });
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (sub === "sync") {
      const data = await callProfiler("/api/sync/pull", { method: "POST", body: {}, timeoutMs: 15000 });
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const data = await callProfiler(`/api/profile?days=${days}`);
    if (asJson) return console.log(JSON.stringify(data, null, 2));
    const md = await callProfiler(`/api/profile/ai-context?days=${days}&budget=${encodeURIComponent(budget)}&format=markdown`);
    process.stdout.write(typeof md === "string" ? md : JSON.stringify(md, null, 2) + "\n");
    return;
  }

  if (cmd === "cmd") {
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : "catalog";
    const asJson = rest.includes("--json");
    const dryRun = rest.includes("--dry-run");
    const confirmCritical = rest.includes("--confirm-critical");
    const domain = readFlag(rest, "--domain") || "";
    const q = readFlag(rest, "--q") || "";
    const surface = readFlag(rest, "--surface") || "cli";
    const intentFlag = readFlag(rest, "--intent") || "";
    const paramsRaw = readFlag(rest, "--params") || "";
    const limit = parseInt(readFlag(rest, "--limit") || "30", 10) || 30;
    const params = paramsRaw ? parseJsonArg(paramsRaw, {}) : {};
    const { getClusterConfig } = require("./lib/cluster");
    const { clusterToken } = getClusterConfig();

    const callCmdApi = async (apiPath, { method = "GET", body = null } = {}) => {
      const headers = { Accept: "application/json" };
      if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
      if (body !== null) headers["Content-Type"] = "application/json";
      const urls = [
        process.env.CLUSTER_AGENT_URL ? process.env.CLUSTER_AGENT_URL.replace(/\/+$/, "") : null,
        "http://127.0.0.1:8080",
        "http://pocket-cloud.local:8080",
      ].filter(Boolean);
      let lastErr = null;
      for (const base of urls) {
        try {
          const res = await fetch(`${base}${apiPath}`, {
            method,
            headers,
            body: body !== null ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(10000),
          });
          const data = await res.json().catch(() => ({ ok: res.ok }));
          return { status: res.status, data };
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error("Unable to reach cluster-agent command bus");
    };

    if (sub === "catalog") {
      const qs = new URLSearchParams();
      if (domain) qs.set("domain", domain);
      if (q) qs.set("q", q);
      if (surface && surface !== "cli") qs.set("surface", surface);
      const { data } = await callCmdApi(`/api/cmd/catalog${qs.toString() ? `?${qs}` : ""}`);
      if (asJson) return console.log(JSON.stringify(data, null, 2));
      console.log(`Command Bus Catalog (${(data.actions || []).length} action(s), ${(data.groups || []).length} group(s)):`);
      for (const a of data.actions || []) {
        console.log(`  - ${a.id.padEnd(28)} [${a.domain}/${a.privacyMin}/${a.safetyLevel}] ${a.title}`);
      }
      if (Array.isArray(data.groups) && data.groups.length) {
        console.log("Groups:");
        for (const g of data.groups) {
          console.log(`  - ${g.id.padEnd(36)} (${g.label})`);
        }
      }
      return;
    }

    if (sub === "history") {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (domain) qs.set("domain", domain);
      const { data } = await callCmdApi(`/api/cmd/history?${qs}`);
      if (asJson) return console.log(JSON.stringify(data, null, 2));
      for (const h of data.history || []) {
        console.log(`${h.ts}  ${String(h.actionId).padEnd(24)} [${h.surface}] ${h.status} (${h.latencyMs}ms) — ${h.summary || ""}`);
      }
      return;
    }

    if (sub === "resolve" || sub === "run" || sub === "dispatch") {
      const posArgs = rest.slice(1).filter((t, idx, arr) => !t.startsWith("-") && (idx === 0 || !["--domain", "--q", "--surface", "--intent", "--params", "--limit"].includes(arr[idx - 1])));
      const targetStr = posArgs.join(" ").trim();
      const looksLikeId = targetStr && /^[a-z0-9_-]+(?:\.[a-z0-9_-]+){1,2}$/i.test(targetStr);
      const payload = {
        actionId: looksLikeId ? targetStr : null,
        intent: intentFlag || (!looksLikeId ? targetStr : null),
        params,
        source: { surface, actor: "cli" },
        options: { dryRun, confirmCritical },
      };
      const endpoint = sub === "resolve" ? "/api/cmd/resolve" : "/api/cmd/dispatch";
      const { status, data } = await callCmdApi(endpoint, { method: "POST", body: payload });
      if (asJson) return console.log(JSON.stringify(data, null, 2));
      if (status >= 400) {
        console.error(`Command ${sub} (${status}): ${data.warning || data.error || data.summary || "Failed"}`);
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(data, null, 2));
      return;
    }

    throw new Error(`Unknown cmd subcommand '${sub}'. Expected catalog, resolve, run, or history.`);
  }

  if (cmd === "cleanup") {
    const asJson = rest.includes("--json");
    const includePrevBackups = rest.includes("--include-prev");
    const targetArg = rest.find((a) => !a.startsWith("-")) || "all";
    const res = await cleanupCluster({ nodeId: targetArg, includePrevBackups });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(
        `Cleanup complete: killed ${res.totalKilledOrphans} orphans | freed ${res.totalFreedBytesMB} MB caches (+${res.totalFreedDiskMB} MB disk avail)`
      );
      for (const r of res.results || []) {
        if (!r.ok) {
          console.log(`- ${r.nodeId}: FAIL (${r.error || "error"})`);
        } else {
          console.log(
            `- ${r.nodeId}: killed=${r.killedOrphans} remaining=${r.remainingOrphans ?? "?"} freed=${r.freedBytesMB}MB RAM_avail=${r.memBeforeAvailMB}->${r.memAfterAvailMB}MB swapUsed=${r.swapBeforeMB}->${r.swapAfterMB}MB`
          );
        }
      }
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "travel") {
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : "status";
    const subArgs = rest[0] && !rest[0].startsWith("-") ? rest.slice(1) : rest.slice();
    const asJson = subArgs.includes("--json");

    if (sub === "usb") {
      const script = path.join(REPO_ROOT, "scripts", "usb-tether-connect.sh");
      execFileSync(script, subArgs, { stdio: "inherit" });
      return;
    }

    const invNodes = loadInventory().nodes || [];
    const probeNode = invNodes.find((n) => !n.platform || n.platform === "android") || invNodes[0];
    if (!probeNode) throw new Error("No nodes found in inventory/nodes.json");

    if (sub === "status") {
      let data;
      for (const n of invNodes) {
        try {
          const r = await nodeRequest(n, "GET", "/api/cluster/travel");
          if (r.ok && r.data) {
            data = r.data;
            break;
          }
        } catch {}
      }
      if (!data) throw new Error("No reachable node answered /api/cluster/travel");
      if (asJson) return console.log(JSON.stringify(data, null, 2));

      console.log(
        `Pocket Cloud On The Go | Home Subnet: ${data.homeSubnet || "?"}.0/24 | Roaming: ${data.roamingNodes || 0} | Tethered: ${data.tetheredNodes || 0}`
      );
      if (data.recommendedGrabNode) {
        console.log(`Recommended Grab-and-Go Phone: ${data.recommendedGrabNode}`);
      }
      console.log("NODE                 STATUS   BATT   SUBNET          TAILSCALE        TRAVEL READINESS");
      for (const n of data.nodes || []) {
        if (n.platform && n.platform !== "android") continue;
        const st = n.online ? "ONLINE" : "OFFLINE";
        const batt = n.battery && typeof n.battery.percentage === "number" ? `${n.battery.percentage}%`.padEnd(6) : "-".padEnd(6);
        const subNetStr = `${n.subnet ? n.subnet + ".0/24" : "-"}`.padEnd(15);
        const tsStr = `${n.tailscaleIp || "-"}`.padEnd(16);
        let ready = "offline";
        if (n.online) {
          if (n.activeSingletons && n.activeSingletons.length) {
            ready = `HOSTING SINGLETON: ${n.activeSingletons.join(",")}`;
          } else if (!n.tailscaleIp) {
            ready = "NO TAILSCALE";
          } else {
            const tags = [];
            if (n.isRoaming) tags.push("ROAMING");
            if (n.usbTetherActive) tags.push("USB-TETHER");
            if (n.btTetherActive) tags.push("BT-TETHER");
            ready = tags.length ? `READY TO GRAB (${tags.join("+")})` : "READY TO GRAB";
          }
        }
        console.log(`${String(n.nodeId).padEnd(20)} ${st.padEnd(8)} ${batt} ${subNetStr} ${tsStr} ${ready}`);
      }
      console.log("\nWhen roaming on iPhone Personal Hotspot (Wi-Fi or Bluetooth PAN) or Laptop USB Tether:");
      console.log("  Open http://pocket-cloud.local:8080/ on iPhone Safari or tethered laptop browser.");
      return;
    }

    if (sub === "prepare") {
      const targetId = subArgs.find((a) => !a.startsWith("-"));
      if (!targetId) throw new Error("Usage: clusterctl travel prepare <node> [--failover]");
      const doFailover = subArgs.includes("--failover");
      const targetNode = getNode(targetId);
      const stRes = await nodeRequest(targetNode, "GET", "/api/status?refresh=1");
      const st = stRes.data;
      if (!st || !st.tailscaleIp) {
        throw new Error(`Node '${targetId}' does not have an active Tailscale IP; sign into Tailscale first.`);
      }

      const singletonMap = {
        "node-red": path.join(REPO_ROOT, "scripts", "node-red-ctl.sh"),
        zigbee2mqtt: path.join(REPO_ROOT, "scripts", "zigbee2mqtt-ctl.sh"),
        mosquitto: path.join(REPO_ROOT, "scripts", "mqtt-ctl.sh"),
      };
      const runningSingletons = (st.services || [])
        .filter((s) => s.state === "run" && singletonMap[s.name])
        .map((s) => s.name);

      if (runningSingletons.length) {
        if (!doFailover) {
          throw new Error(
            `Node '${targetId}' is currently hosting home automation singleton(s): ${runningSingletons.join(", ")}. ` +
              `Re-run with --failover to migrate them back to a stay-at-home phone before grabbing '${targetId}'.`
          );
        }
        for (const svcName of runningSingletons) {
          console.log(`[travel] Failing over '${svcName}' off '${targetId}'...`);
          execFileSync(singletonMap[svcName], ["failover"], { stdio: "inherit" });
        }
      }

      await syncCluster({ logger: console.log });
      await nodeRequest(targetNode, "POST", "/api/hardware/wakelock", { enabled: true }).catch(() => {});

      console.log(`\n=== '${targetId}' is READY TO GRAB ===`);
      console.log(`- Tailscale IP : ${st.tailscaleIp}`);
      console.log(`- Battery      : ${st.battery && st.battery.percentage != null ? st.battery.percentage + "%" : "unknown"}`);
      console.log(`- WakeLock     : asserted`);
      console.log(`- iPhone Hotspot : Connect '${targetId}' to iPhone Personal Hotspot (Wi-Fi) -> open http://pocket-cloud.local:8080/`);
      console.log(`- iPhone BT PAN  : Pair iPhone with Personal Hotspot ON & enable Internet access on '${targetId}' -> Tailscale tunnels home`);
      console.log(`- Laptop USB     : Toggle USB Tethering -> plug into laptop -> run ./scripts/clusterctl travel usb`);
      return;
    }

    throw new Error(`Unknown travel subcommand '${sub}'. Try: status | prepare <node> [--failover] | usb`);
  }

  if (cmd === "push") {
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : "status";
    const subArgs = rest[0] && !rest[0].startsWith("-") ? rest.slice(1) : rest.slice();
    const asJson = subArgs.includes("--json");
    const getFlag = (flag) => {
      const idx = subArgs.indexOf(flag);
      return idx >= 0 && subArgs[idx + 1] ? String(subArgs[idx + 1]).trim() : "";
    };
    const invNodes = loadInventory().nodes || [];
    const localHost = os.hostname();
    const hasAgyCap = (n) => Array.isArray(n.capabilities) && n.capabilities.includes("agy");
    const agyNode =
      invNodes.find((n) => n.id === localHost && hasAgyCap(n) && !isUserEndpoint(n) && n.platform !== "android") ||
      invNodes.find((n) => n.platform !== "android" && !isUserEndpoint(n) && hasAgyCap(n)) ||
      invNodes.find((n) => n.platform !== "android" && hasAgyCap(n)) ||
      invNodes[0];
    if (!agyNode) throw new Error("No nodes found in inventory/nodes.json");

    if (sub === "status" || sub === "devices") {
      const r = await nodeRequest(agyNode, "GET", "/api/agy/push/apns/status");
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      const d = r.data || {};
      console.log(
        `APNs: ${d.ready ? "READY" : d.configured ? "CONFIGURED (no devices)" : "NEEDS SETUP"} | enabled=${Boolean(d.enabled)} | key=${d.hasKey ? "present" : "missing"} | keyId=${d.keyId || "-"} | teamId=${d.teamId || "-"} | bundleId=${d.bundleId || "-"} | devices=${d.deviceCount || 0}`
      );
      for (const dev of d.devices || []) {
        console.log(
          `  - ${dev.label || "iPhone"} [${dev.environment}] …${dev.tokenSuffix || ""} v${dev.appVersion || "?"} id=${dev.deviceId || "-"} lastOk=${dev.lastDeliveredAt || "-"}` +
            (dev.lastError ? ` err="${dev.lastError}"` : "")
        );
      }
      return;
    }

    if (sub === "setup") {
      const keyPath = getFlag("--key-path");
      const keyId = getFlag("--key-id");
      const teamId = getFlag("--team-id") || "U899J24PB5";
      const bundleId = getFlag("--bundle-id") || "com.swiftirons.pocketcloud";
      const defaultEnvironment = getFlag("--env") || "production";
      if (!keyId) throw new Error("Usage: clusterctl push setup --key-path <AuthKey.p8> --key-id <10-char> [--team-id U899J24PB5]");
      const body = { enabled: true, keyId, teamId, bundleId, defaultEnvironment };
      if (keyPath) {
        const resolved = path.resolve(keyPath.replace(/^~\//, `${os.homedir()}/`));
        if (!fs.existsSync(resolved)) throw new Error(`APNs key file not found: ${resolved}`);
        const pem = fs.readFileSync(resolved, "utf8");
        if (!pem.includes("PRIVATE KEY")) throw new Error(`Invalid APNs .p8 file: ${resolved}`);
        body.keyPem = pem;
      }
      const r = await nodeRequest(agyNode, "POST", "/api/agy/push/apns/config", body);
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      const a = (r.data && r.data.apns) || {};
      console.log(`APNs configured: keyId=${a.keyId} teamId=${a.teamId} bundleId=${a.bundleId} hasKey=${Boolean(a.hasKey)} devices=${a.deviceCount || 0}`);
      return;
    }

    if (sub === "test") {
      const deviceId = getFlag("--device");
      const category = getFlag("--category") || "AGY_SESSION";
      const r = await nodeRequest(agyNode, "POST", "/api/agy/push/apns/test", { deviceId, category });
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      const d = r.data || {};
      console.log(`APNs test: ok=${Boolean(d.ok)} sent=${d.sent || 0} failed=${d.failed || 0} pruned=${d.pruned || 0}`);
      for (const resItem of d.results || []) {
        console.log(
          `  - …${resItem.tokenSuffix || ""} [${resItem.environment}] HTTP ${resItem.status} ${resItem.ok ? "OK" : resItem.reason || "ERR"}` +
            (resItem.environmentMismatchHint ? ` (${resItem.environmentMismatchHint})` : "")
        );
      }
      if (!d.ok) process.exit(1);
      return;
    }

    throw new Error(`Unknown push subcommand '${sub}' (expected status|devices|setup|test)`);
  }

  if (cmd === "agy") {
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : "info";
    const subArgs = rest[0] && !rest[0].startsWith("-") ? rest.slice(1) : rest.slice();
    const asJson = subArgs.includes("--json");
    const invNodes = loadInventory().nodes || [];
    const localHost = os.hostname();
    const hasAgyCap = (n) => Array.isArray(n.capabilities) && n.capabilities.includes("agy");
    const agyNode =
      invNodes.find((n) => n.id === localHost && hasAgyCap(n) && !isUserEndpoint(n) && n.platform !== "android") ||
      invNodes.find((n) => n.platform !== "android" && !isUserEndpoint(n) && hasAgyCap(n)) ||
      invNodes.find((n) => n.platform !== "android" && hasAgyCap(n)) ||
      invNodes.find((n) => hasAgyCap(n)) ||
      invNodes.find((n) => Array.isArray(n.roles) && n.roles.includes("agy")) ||
      invNodes[0];
    if (!agyNode) throw new Error("No nodes found in inventory/nodes.json");

    if (sub === "info") {
      const r = await nodeRequest(agyNode, "GET", "/api/agy/info");
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      const d = r.data || {};
      const harnessId = (d.harness && d.harness.id) || d.activeHarness || "agy";
      console.log(
        `AGY Core: ${d.available ? "AVAILABLE" : "UNAVAILABLE"} | harness=${harnessId} | host=${d.activeHost || "-"} | version=${d.agyVersion || "-"} | defaultModel=${d.defaultModel || "-"} | queuePending=${d.queuePendingCount || 0}`
      );
      for (const h of d.hosts || []) {
        console.log(`  - ${h.nodeId} (${h.platform || "?"}) v${h.agyVersion || "?"} lan=${h.lanIp || "-"} ts=${h.tailscaleIp || "-"}`);
      }
      return;
    }

    if (sub === "harness" || sub === "harnesses") {
      const action = subArgs[0] && !subArgs[0].startsWith("-") ? subArgs[0] : "list";
      if (action === "use" || action === "set") {
        const targetHarness = subArgs[1];
        if (!targetHarness) throw new Error("Usage: clusterctl agy harness use <agy|claude|codex|auto>");
        const r = await nodeRequest(agyNode, "POST", "/api/agy/harness", { harness: targetHarness });
        if (asJson) return console.log(JSON.stringify(r.data, null, 2));
        const d = r.data || {};
        console.log(`Active harness: ${d.resolvedHarness || targetHarness} (requested=${d.activeHarness || targetHarness}, defaultModel=${d.defaultModel || "-"})`);
        return;
      }
      const r = await nodeRequest(agyNode, "GET", "/api/agy/harnesses");
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      const d = r.data || {};
      console.log(`Active harness: ${d.resolvedHarness || "-"} (configured=${d.activeHarness || "-"})`);
      for (const h of d.harnesses || []) {
        const mark = h.active ? "*" : " ";
        const status = h.installed ? `installed v${h.version || "?"}` : "not installed";
        console.log(` ${mark} ${h.id.padEnd(10)} ${h.label.padEnd(22)} [${status}] default=${h.defaultModel || "-"}`);
      }
      return;
    }

    if (sub === "models") {
      const r = await nodeRequest(agyNode, "GET", "/api/agy/models");
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      console.log(`Default model: ${r.data.defaultModel}`);
      for (const m of r.data.models || []) {
        console.log(`- ${m.id.padEnd(28)} ${m.label || ""}`);
      }
      return;
    }

    if (sub === "usage") {
      const refresh = subArgs.includes("--refresh");
      const r = await nodeRequest(agyNode, "GET", "/api/agy/usage" + (refresh ? "?refresh=1" : ""));
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      const d = r.data || {};
      const meta = [
        `host=${d.hostNodeId || agyNode.nodeId || "-"}`,
        `fetched=${d.fetchedAt || "-"}`,
        d.cached ? "cached" : "fresh",
        d.stale ? "STALE" : null,
      ].filter(Boolean).join(" | ");
      console.log(`AGY Usage (${meta})`);
      if (d.error) console.log(`Note: ${d.error}`);
      for (const g of d.groups || []) {
        console.log(`\n${g.name}`);
        for (const b of g.buckets || []) {
          const win = b.window ? ` [${b.window}]` : "";
          const rst = b.resetTime ? ` (resets ${b.resetTime})` : "";
          console.log(`  - ${b.name}${win}: ${b.remainingPct}% remaining${rst}`);
        }
      }
      if (d.economy) {
        console.log(
          `\nEconomy Mode: mode=${d.economy.mode} active=${d.economy.active} chatTarget=${d.economy.recommendedChatModel} fastTarget=${d.economy.recommendedFastModel}`
        );
      }
      if (d.breakdown && d.breakdown.windows) {
        const fmtTok = (n) => {
          const v = Number(n || 0);
          if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
          if (v >= 1e3) return `${Math.round(v / 1e3)}k`;
          return String(v);
        };
        console.log("\nManual vs Automation:");
        for (const wk of ["5h", "24h", "7d"]) {
          const w = d.breakdown.windows[wk];
          if (!w) continue;
          console.log(
            `  - ${wk.padEnd(3)} Manual ${w.manual.sharePct}% (${fmtTok(w.manual.tokens)} tok) | Auto ${w.automation.sharePct}% (${fmtTok(w.automation.tokens)} tok)`
          );
        }
        const top24 = (d.breakdown.windows["24h"] && d.breakdown.windows["24h"].sources) || [];
        if (top24.length) {
          console.log("  Top 24h sources:");
          for (const s of top24.slice(0, 5)) {
            console.log(`    - [${s.bucket === "automation" ? "AUTO" : "MAN"}] ${s.label}: ${fmtTok(s.tokens)} tok (${s.sharePct}%)`);
          }
        }
      }
      return;
    }

    if (sub === "economy") {
      const action = (subArgs.find((a) => !a.startsWith("-")) || "status").toLowerCase();
      if (["auto", "on", "off"].includes(action)) {
        const r = await nodeRequest(agyNode, "POST", "/api/agy/economy", { mode: action });
        if (asJson) return console.log(JSON.stringify(r.data, null, 2));
        const e = (r.data && r.data.economy) || {};
        console.log(
          `AGY Economy: mode=${e.mode} active=${e.active} reason=${e.reason} chatTarget=${e.recommendedChatModel} fastTarget=${e.recommendedFastModel}`
        );
        return;
      }
      if (action !== "status") {
        throw new Error("Usage: clusterctl agy economy [status|auto|on|off]");
      }
      const r = await nodeRequest(agyNode, "GET", "/api/agy/economy");
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      const e = (r.data && r.data.economy) || {};
      console.log(
        `AGY Economy: mode=${e.mode} active=${e.active} geminiWk=${e.geminiWeeklyPct ?? "-"}% claudeWk=${e.claudeWeeklyPct ?? "-"}% chatTarget=${e.recommendedChatModel} fastTarget=${e.recommendedFastModel}`
      );
      return;
    }

    if (sub === "audit") {
      const { runAiUsageAudit, formatAiUsageAuditText } = require("./lib/ai-audit");
      let days = 7;
      for (let i = 0; i < subArgs.length; i += 1) {
        if (subArgs[i] === "--days" && subArgs[i + 1]) {
          days = Number(subArgs[i + 1]) || 7;
          i += 1;
        }
      }
      const report = await runAiUsageAudit({ days });
      if (asJson) return console.log(JSON.stringify(report, null, 2));
      console.log(formatAiUsageAuditText(report));
      return;
    }

    if (sub === "rolling") {
      const { checkRollingStatus, applyRuntimeSync } = require("../shared/agent-harness/rolling-update");
      const action = (subArgs[0] && !subArgs[0].startsWith("--")) ? subArgs[0].toLowerCase() : "status";
      const updateCli = subArgs.includes("--update-cli");
      const offline = subArgs.includes("--offline");
      if (action === "sync") {
        const res = await applyRuntimeSync({ updateCli });
        if (asJson) return console.log(JSON.stringify(res, null, 2));
        console.log(`AGY Rolling Sync: ${res.updated.length} change(s) applied.`);
        for (const u of res.updated) {
          console.log(`  - ${u.target} :: ${u.key}: ${JSON.stringify(u.from)} -> ${JSON.stringify(u.to)}`);
        }
        return;
      }
      if (action !== "status") {
        throw new Error("Usage: clusterctl agy rolling [status|sync] [--update-cli] [--json]");
      }
      const st = await checkRollingStatus({ disableNetwork: offline });
      if (asJson) return console.log(JSON.stringify(st, null, 2));
      console.log(
        `AGY Rolling: needsUpdate=${st.needsUpdate} cli=${st.localCliVersion || "-"}/${st.latestCliVersion || "-"} (upd=${st.cliUpdateAvailable}) models=${st.adoptedModelRelease || "-"}/${st.latestModelRelease || "-"} (new=${st.newModels.length}, removed=${st.removedModels.length}) drift=${st.configDrift.length} fp=${st.changeFingerprint}`
      );
      return;
    }

    if (sub === "workspaces") {
      const r = await nodeRequest(agyNode, "GET", "/api/agy/workspaces");
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      for (const w of r.data.workspaces || []) {
        console.log(`- ${w.name.padEnd(32)} ${w.path}${w.isGit ? " [git]" : ""}`);
      }
      return;
    }

    if (sub === "sessions") {
      const r = await nodeRequest(agyNode, "GET", "/api/agy/sessions");
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      for (const s of r.data.sessions || []) {
        console.log(`- [${s.id}] ${s.title} (${s.workspaceName}, ${s.model}, ${s.messageCount} msgs)`);
      }
      return;
    }

    const parseAgyFlags = (argv) => {
      let workspace = null;
      let model = null;
      let mode = null;
      let sessionId = null;
      let host = null;
      const images = [];
      const free = [];
      for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === "--workspace" && argv[i + 1]) workspace = argv[++i];
        else if (a === "--model" && argv[i + 1]) model = argv[++i];
        else if (a === "--mode" && argv[i + 1]) mode = argv[++i];
        else if (a === "--session" && argv[i + 1]) sessionId = argv[++i];
        else if (a === "--host" && argv[i + 1]) host = argv[++i];
        else if (a === "--image" && argv[i + 1]) {
          const imgPath = path.resolve(process.cwd(), argv[++i]);
          if (fs.existsSync(imgPath)) {
            const raw = fs.readFileSync(imgPath);
            const ext = path.extname(imgPath).toLowerCase();
            let mime = "image/png";
            if (ext === ".jpg" || ext === ".jpeg") mime = "image/jpeg";
            else if (ext === ".webp") mime = "image/webp";
            else if (ext === ".gif") mime = "image/gif";
            images.push({
              name: path.basename(imgPath),
              data: `data:${mime};base64,${raw.toString("base64")}`,
              type: mime,
            });
          } else {
            console.warn(`[clusterctl] Warning: image file not found: ${imgPath}`);
          }
        }
        else if (a !== "--json") free.push(a);
      }
      return { workspace, model, mode, sessionId, host, images, text: free.join(" ").trim() };
    };

    if (sub === "ask") {
      const parsed = parseAgyFlags(subArgs);
      if (!parsed.text && !parsed.images.length) {
        throw new Error("Usage: clusterctl agy ask [--image PATH] [--workspace W] [--model M] [--mode auto|plan|safe] [--session ID] <prompt...>");
      }
      const started = await nodeRequest(agyNode, "POST", "/api/agy/chat", {
        prompt: parsed.text,
        images: parsed.images.length ? parsed.images : undefined,
        workspace: parsed.workspace,
        model: parsed.model,
        mode: parsed.mode || "auto",
        sessionId: parsed.sessionId,
        host: parsed.host,
        source: "clusterctl",
      });
      if (!started.ok || !started.data || !started.data.runId) {
        throw new Error(`Failed starting AGY run: ${JSON.stringify(started.data)}`);
      }
      const { runId, sessionId, hostNodeId } = started.data;
      const targetStreamNode = getNode(hostNodeId) || agyNode;
      const streamHost = targetStreamNode.lanIp || targetStreamNode.mdnsHost || targetStreamNode.tailscaleIp || "127.0.0.1";
      const streamPort = targetStreamNode.agentPort || 8080;
      const { clusterToken } = getClusterConfig();
      const sRes = await fetch(`http://${streamHost}:${streamPort}/api/agy/stream/${encodeURIComponent(runId)}`, {
        headers: { "X-Cluster-Token": clusterToken },
      });
      if (!sRes.ok || !sRes.body) {
        throw new Error(`AGY stream failed (HTTP ${sRes.status})`);
      }
      if (!asJson) {
        process.stderr.write(`[agy session=${sessionId} host=${hostNodeId}]\n`);
      }
      const reader = sRes.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let finalPayload = null;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf("\n\n")) >= 0) {
          const rawBlock = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          for (const line of rawBlock.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            let ev;
            try {
              ev = JSON.parse(line.slice(5).trim());
            } catch {
              continue;
            }
            if (ev.type === "delta" && ev.text && !asJson) process.stdout.write(ev.text);
            else if (ev.type === "tool" && ev.tool && !asJson) {
              process.stderr.write(`\n[tool:${ev.tool.name} ${ev.tool.state}]\n`);
            } else if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") {
              finalPayload = ev;
            }
          }
        }
      }
      if (asJson) {
        console.log(JSON.stringify(finalPayload || { ok: false }, null, 2));
      } else {
        process.stdout.write("\n");
      }
      if (finalPayload && (finalPayload.type === "error" || finalPayload.type === "cancelled")) {
        throw new Error(finalPayload.error || `AGY run ${finalPayload.type}`);
      }
      return;
    }

    if (sub === "queue") {
      const qSub = subArgs[0] && !subArgs[0].startsWith("-") ? subArgs[0] : "list";
      const qArgs = subArgs[0] && !subArgs[0].startsWith("-") ? subArgs.slice(1) : subArgs;
      if (qSub === "add") {
        const parsed = parseAgyFlags(qArgs);
        if (!parsed.text && !parsed.images.length) {
          throw new Error("Usage: clusterctl agy queue add [--image PATH] [--workspace W] [--model M] [--mode plan|auto|safe] <prompt...>");
        }
        const r = await nodeRequest(agyNode, "POST", "/api/agy/queue", {
          prompt: parsed.text,
          images: parsed.images.length ? parsed.images : undefined,
          workspace: parsed.workspace,
          model: parsed.model,
          mode: parsed.mode || "plan",
          source: "clusterctl-queue",
        });
        console.log(JSON.stringify(r.data, null, 2));
        return;
      }
      if (qSub === "cancel") {
        const jobId = qArgs[0];
        if (!jobId) throw new Error("Usage: clusterctl agy queue cancel <jobId>");
        const r = await nodeRequest(agyNode, "DELETE", `/api/agy/queue/${encodeURIComponent(jobId)}`);
        console.log(JSON.stringify(r.data, null, 2));
        return;
      }
      const r = await nodeRequest(agyNode, "GET", "/api/agy/queue");
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      for (const j of r.data.jobs || []) {
        console.log(`- [${j.status}] ${j.id}: ${j.title}`);
      }
      return;
    }

    throw new Error(`Unknown agy subcommand '${sub}'. Try: info | harness | models | usage | economy | audit | rolling | workspaces | sessions | ask | queue`);
  }

  if (cmd === "tls") {
    const sub = rest[0] || "status";
    const subArgs = rest.slice(1);
    let nodeId = null;
    let forceCa = false;
    for (let i = 0; i < subArgs.length; i += 1) {
      if (subArgs[i] === "--node" && subArgs[i + 1]) nodeId = subArgs[++i];
      else if (subArgs[i] === "--force-ca") forceCa = true;
    }
    if (sub === "setup" || sub === "renew") {
      const out = await setupClusterTls({ forceCa: sub === "setup" && forceCa, nodeId });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (sub === "status") {
      console.log(JSON.stringify(await getTlsStatus(), null, 2));
      return;
    }
    throw new Error(`Unknown tls subcommand '${sub}'`);
  }

  if (cmd === "secrets") {
    await handleSecretsCommand(rest);
    return;
  }

  if (cmd === "remote") {
    await handleRemoteCommand(rest);
    return;
  }

  if (cmd === "auth") {
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : "pair";
    const asJson = rest.includes("--json");
    const { clusterToken } = getClusterConfig();
    const haBase = "http://pocket-cloud.local:8080";

    const authApiCall = async (method, apiPath, bodyObj = null, timeoutMs = 6000) => {
      try {
        const headers = {};
        if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
        if (bodyObj !== null && bodyObj !== undefined) headers["Content-Type"] = "application/json";
        const res = await fetch(`${haBase}${apiPath}`, {
          method,
          headers,
          body: bodyObj !== null && bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        return data;
      } catch (err) {
        if (err && err.message && !/fetch failed|timeout|abort|ECONN|ENOTFOUND|EHOSTUNREACH/i.test(err.message)) {
          throw err;
        }
      }
      const nodes = loadInventory().nodes || [];
      let lastErr = null;
      for (const n of nodes) {
        try {
          const r = await nodeRequest(n, method, apiPath, bodyObj, { timeoutMs: 4000 });
          if (r.ok && r.data) return r.data;
          if (r.data && r.data.error && r.status >= 400 && r.status < 500) {
            throw new Error(r.data.error);
          }
        } catch (e) {
          if (e && e.message && !/unreachable|timeout|abort|ECONN/i.test(e.message)) {
            throw e;
          }
          lastErr = e;
        }
      }
      throw lastErr || new Error("No reachable cluster node");
    };

    const promptHiddenPin = (label) =>
      new Promise((resolve, reject) => {
        if (!process.stdin.isTTY) {
          return reject(new Error("Interactive terminal required; pass PIN as argument"));
        }
        const stdin = process.stdin;
        const wasRaw = Boolean(stdin.isRaw);
        let value = "";
        process.stdout.write(label);
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding("utf8");
        const cleanup = () => {
          stdin.removeListener("data", onData);
          try {
            stdin.setRawMode(wasRaw);
          } catch {}
          stdin.pause();
        };
        const onData = (ch) => {
          for (const c of ch) {
            if (c === "\r" || c === "\n") {
              process.stdout.write("\n");
              cleanup();
              resolve(value);
              return;
            }
            if (c === "\u0003") {
              process.stdout.write("\n");
              cleanup();
              reject(new Error("Cancelled"));
              return;
            }
            if (c === "\u007f" || c === "\b") {
              if (value.length > 0) {
                value = value.slice(0, -1);
                process.stdout.write("\b \b");
              }
              continue;
            }
            if (c >= " ") {
              value += c;
              process.stdout.write("*");
            }
          }
        };
        stdin.on("data", onData);
      });

    if (sub === "token") {
      console.log(clusterToken);
      return;
    }
    if (sub === "link") {
      console.log(`${haBase}/#unlock=${encodeURIComponent(clusterToken)}`);
      return;
    }
    if (sub === "status") {
      let data = null;
      try {
        const res = await fetch(`${haBase}/api/auth/status`, {
          headers: clusterToken ? { "X-Cluster-Token": clusterToken } : {},
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok) data = await res.json();
      } catch {}
      if (!data) {
        const firstNode = (loadInventory().nodes || [])[0];
        if (!firstNode) throw new Error("No nodes in inventory");
        data = (await nodeRequest(firstNode, "GET", "/api/auth/status")).data;
      }
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (sub === "pin") {
      const pinAction = rest[1] && !rest[1].startsWith("-") ? rest[1] : "status";
      if (pinAction === "status") {
        if (rest.includes("--all")) {
          const nodes = loadInventory().nodes || [];
          const rows = await Promise.all(
            nodes.map(async (n) => {
              try {
                const r = await nodeRequest(n, "GET", "/api/auth/status", null, { timeoutMs: 3000 });
                return {
                  nodeId: n.id,
                  ok: true,
                  masterPinConfigured: Boolean(r.data && r.data.masterPinConfigured),
                  masterPinUpdatedAt: (r.data && r.data.masterPinUpdatedAt) || null,
                };
              } catch (e) {
                return { nodeId: n.id, ok: false, error: e.message };
              }
            })
          );
          if (asJson) return console.log(JSON.stringify({ nodes: rows }, null, 2));
          for (const row of rows) {
            if (!row.ok) {
              console.log(`${row.nodeId.padEnd(20)} unreachable (${row.error})`);
            } else {
              console.log(
                `${row.nodeId.padEnd(20)} ${row.masterPinConfigured ? `Configured (${row.masterPinUpdatedAt || "active"})` : "Not set"}`
              );
            }
          }
          return;
        }
        const data = await authApiCall("GET", "/api/auth/status", null, 4000);
        if (asJson) return console.log(JSON.stringify(data, null, 2));
        console.log(
          `Personal Unlock PIN: ${data.masterPinConfigured ? `Configured (updated ${data.masterPinUpdatedAt || "unknown"})` : "Not set"}`
        );
        if (!data.masterPinConfigured) {
          console.log("Set one with: ./scripts/clusterctl auth pin set");
        }
        return;
      }
      if (pinAction === "set") {
        let pin = rest[2] && !rest[2].startsWith("-") ? rest[2] : "";
        if (!pin) {
          if (process.stdin.isTTY) {
            const p1 = (await promptHiddenPin("Enter new Personal Unlock PIN (4-12 digits): ")).replace(/[\s-]+/g, "");
            const p2 = (await promptHiddenPin("Confirm PIN: ")).replace(/[\s-]+/g, "");
            if (p1 !== p2) throw new Error("PINs do not match");
            pin = p1;
          } else {
            const fs = require("fs");
            pin = fs.readFileSync(0, "utf8").trim();
          }
        }
        pin = String(pin || "").replace(/[\s-]+/g, "");
        if (!/^\d{4,12}$/.test(pin)) {
          throw new Error("PIN must be 4 to 12 digits (numbers only)");
        }
        const out = await authApiCall("POST", "/api/auth/pin", { pin }, 8000);
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        const rep = out.replicated && out.replicated.total != null ? `${out.replicated.ok}/${out.replicated.total} peers` : "peers";
        console.log(`Personal Unlock PIN saved on ${out.nodeId || "cluster"} (replicated to ${rep}).`);
        return;
      }
      if (pinAction === "clear" || pinAction === "remove" || pinAction === "delete") {
        const out = await authApiCall("DELETE", "/api/auth/pin", null, 8000);
        if (asJson) return console.log(JSON.stringify(out, null, 2));
        const rep = out.replicated && out.replicated.total != null ? `${out.replicated.ok}/${out.replicated.total} peers` : "peers";
        console.log(`Personal Unlock PIN removed on ${out.nodeId || "cluster"} (replicated to ${rep}).`);
        return;
      }
      throw new Error(`Unknown auth pin action '${pinAction}'. Try: status | set | clear`);
    }
    if (sub === "pair") {
      let data = null;
      try {
        const res = await fetch(`${haBase}/api/auth/pair/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Cluster-Token": clusterToken },
          body: "{}",
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) data = await res.json();
      } catch {}
      if (!data) {
        const nodes = loadInventory().nodes || [];
        for (const n of nodes) {
          try {
            const r = await nodeRequest(n, "POST", "/api/auth/pair/start", {}, { timeoutMs: 4000 });
            if (r.ok && r.data && r.data.code) {
              data = r.data;
              break;
            }
          } catch {}
        }
      }
      if (!data || !data.code) {
        throw new Error("Could not generate pairing PIN from any cluster node");
      }
      if (asJson) return console.log(JSON.stringify(data, null, 2));
      const spaced = `${String(data.code).slice(0, 3)} ${String(data.code).slice(3)}`;
      console.log(`Pocket Cloud 6-Digit Pairing PIN: ${spaced}`);
      console.log(`Expires in: ${data.ttlSec || 300}s (replicated across peers via ${data.nodeId || "cluster"})`);
      console.log(`On iPhone 16: open http://pocket-cloud.local:8080/ -> tap Unlock -> enter PIN`);
      console.log(`1-Tap Unlock Link: ${data.unlockUrl || `${haBase}/#unlock=${encodeURIComponent(clusterToken)}`}`);
      return;
    }
    throw new Error(`Unknown auth subcommand '${sub}'. Try: status | pin | pair | link | token`);
  }

  if (cmd === "guardian") {
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : "status";
    const subArgs = rest[0] && !rest[0].startsWith("-") ? rest.slice(1) : rest.slice();
    const asJson = subArgs.includes("--json");
    const invNodes = loadInventory().nodes || [];
    const localHost = os.hostname();
    const hasAgyCap = (n) => Array.isArray(n.capabilities) && n.capabilities.includes("agy");
    const agyNode =
      invNodes.find((n) => n.id === localHost && hasAgyCap(n) && !isUserEndpoint(n) && n.platform !== "android") ||
      invNodes.find((n) => n.platform !== "android" && !isUserEndpoint(n) && hasAgyCap(n)) ||
      invNodes.find((n) => n.platform !== "android" && hasAgyCap(n)) ||
      invNodes.find((n) => hasAgyCap(n)) ||
      invNodes.find((n) => Array.isArray(n.roles) && n.roles.includes("agy")) ||
      invNodes[0];
    if (!agyNode) throw new Error("No nodes found in inventory/nodes.json");

    if (sub === "status") {
      const r = await nodeRequest(agyNode, "GET", "/api/guardian/status");
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      const d = r.data || {};
      const st = d.state || {};
      const cfg = d.config || {};
      console.log(
        `Guardian: ${d.available ? "ACTIVE" : "UNAVAILABLE"} | host=${d.hostNodeId || "-"} | mode=${cfg.mode || "-"} | mood=${st.lastMood || "-"} | grace=${cfg.absenceGraceMinutes || 15}m`
      );
      if (st.lastHeadline) console.log(`Headline: ${st.lastHeadline}`);
      if (st.lastNarrative) console.log(`Summary:  ${st.lastNarrative}`);
      console.log(`Samples: ${d.historyCount || 0} | Runs: ${d.runsCount || 0} | Last sample: ${st.lastSampleAt || "-"} | Last AI: ${st.lastAiRunAt || "-"}`);
      const cogs = Object.values(st.cogs || {}).sort((a, b) => String(a.nodeId).localeCompare(String(b.nodeId)));
      if (cogs.length) {
        console.log("COGS:");
        for (const c of cogs) {
          const off = c.offlineMinutes ? ` offline=${c.offlineMinutes}m` : "";
          const sgs = Array.isArray(c.lastSingletons) && c.lastSingletons.length ? ` singletons=[${c.lastSingletons.join(",")}]` : "";
          console.log(`  - ${String(c.nodeId).padEnd(20)} ${String(c.state).padEnd(18)}${off}${sgs}`);
        }
      }
      return;
    }

    if (sub === "run") {
      const dryRun = subArgs.includes("--dry-run");
      let model = null;
      for (let i = 0; i < subArgs.length; i += 1) {
        if (subArgs[i] === "--model") model = subArgs[++i] || null;
      }
      const r = await nodeRequest(
        agyNode,
        "POST",
        "/api/guardian/run",
        { trigger: "manual-cli", dryRun, model },
        { timeoutMs: 150000 }
      );
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      const d = r.data || {};
      if (!d.ok) throw new Error(d.error || "Guardian sweep failed");
      const run = d.run || {};
      console.log(`[Guardian ${run.dryRun ? "DRY-RUN" : "AUTO"} | ${run.mood} | ${run.durationSec}s] ${run.headline}`);
      if (run.narrative) console.log(run.narrative);
      for (const a of run.actionsExecuted || []) {
        const tgt = a.nodeId || a.app || "cluster";
        console.log(`  * ${a.type}(${tgt}) -> ${a.status}${a.error ? `: ${a.error}` : a.reason ? ` (${a.reason})` : ""}`);
      }
      return;
    }

    if (sub === "history") {
      let limit = 24;
      for (let i = 0; i < subArgs.length; i += 1) {
        if (subArgs[i] === "--limit") limit = parseInt(subArgs[++i] || "24", 10) || 24;
      }
      const r = await nodeRequest(agyNode, "GET", `/api/guardian/history?limit=${limit}`);
      console.log(JSON.stringify(r.data, null, 2));
      return;
    }

    if (sub === "runs") {
      let limit = 10;
      for (let i = 0; i < subArgs.length; i += 1) {
        if (subArgs[i] === "--limit") limit = parseInt(subArgs[++i] || "10", 10) || 10;
      }
      const r = await nodeRequest(agyNode, "GET", `/api/guardian/runs?limit=${limit}`);
      if (asJson) return console.log(JSON.stringify(r.data, null, 2));
      for (const run of (r.data && r.data.runs) || []) {
        console.log(`- [${run.finishedAt || run.startedAt}] ${run.trigger}${run.dryRun ? "/dry" : ""} mood=${run.mood}: ${run.headline}`);
      }
      return;
    }

    if (sub === "config") {
      const patch = {};
      for (let i = 0; i < subArgs.length; i += 1) {
        const a = subArgs[i];
        if (a === "--mode") {
          patch.mode = subArgs[++i];
          patch.enabled = patch.mode !== "off";
        } else if (a === "--grace-min") {
          patch.absenceGraceMinutes = Number(subArgs[++i]);
        } else if (a === "--periodic-min") {
          patch.periodicCheckMinutes = Number(subArgs[++i]);
        } else if (a === "--model") {
          patch.model = subArgs[++i];
        }
      }
      const r = await nodeRequest(agyNode, "POST", "/api/guardian/config", patch);
      console.log(JSON.stringify(r.data, null, 2));
      return;
    }

    if (sub === "accept" || sub === "reset") {
      let targetId = null;
      let reason = null;
      for (let i = 0; i < subArgs.length; i += 1) {
        if (subArgs[i] === "--reason") reason = subArgs[++i];
        else if (!subArgs[i].startsWith("-") && !targetId) targetId = subArgs[i];
      }
      if (!targetId) throw new Error(`Usage: clusterctl guardian ${sub} <nodeId>`);
      const endpoint =
        sub === "accept"
          ? `/api/guardian/cogs/${encodeURIComponent(targetId)}/accept`
          : `/api/guardian/cogs/${encodeURIComponent(targetId)}/reset`;
      const r = await nodeRequest(agyNode, "POST", endpoint, reason ? { reason } : {});
      console.log(JSON.stringify(r.data, null, 2));
      return;
    }

    throw new Error(`Unknown guardian subcommand '${sub}'. Try: status | run | history | runs | config | accept | reset`);
  }

  if (cmd === "node-red") {
    const script = path.join(REPO_ROOT, "scripts", "node-red-ctl.sh");
    execFileSync(script, rest, { stdio: "inherit" });
    return;
  }

  if (cmd === "zigbee2mqtt" || cmd === "z2m") {
    const script = path.join(REPO_ROOT, "scripts", "zigbee2mqtt-ctl.sh");
    execFileSync(script, rest, { stdio: "inherit" });
    return;
  }

  if (cmd === "mqtt") {
    const script = path.join(REPO_ROOT, "scripts", "mqtt-ctl.sh");
    execFileSync(script, rest, { stdio: "inherit" });
    return;
  }

  if (cmd === "rollback") {
    const script = path.join(REPO_ROOT, "scripts", "cluster-rollback.sh");
    execFileSync(script, rest, { stdio: "inherit" });
    return;
  }

  if (cmd === "pair-adb") {
    const script = path.join(REPO_ROOT, "scripts", "pair-wireless-adb.sh");
    execFileSync(script, rest, { stdio: "inherit" });
    return;
  }

  if (cmd === "graph") {
    const sub = rest[0] || "summary";
    const subArgs = rest.slice(1);
    if (sub === "context-sync") {
      const { standards } = require("../shared/knowledge-graph");
      const wcs = standards.waymarkContextSync;
      const mode = (subArgs[0] && !subArgs[0].startsWith("--") ? subArgs[0] : "status").toLowerCase();
      const flagArgs = subArgs[0] && !subArgs[0].startsWith("--") ? subArgs.slice(1) : subArgs;
      if (mode === "status") {
        console.log(JSON.stringify(wcs.getContextSyncStatus(), null, 2));
        return;
      }
      const dryRun = mode === "preview" || flagArgs.includes("--dry-run");
      const force = flagArgs.includes("--force");
      const includeDocs = !flagArgs.includes("--no-docs");
      const includeSheets = !flagArgs.includes("--no-sheets");
      let outDir = mode === "preview" ? "/tmp/gemini-ctx-preview" : null;
      for (let i = 0; i < flagArgs.length; i++) {
        if (flagArgs[i] === "--out-dir" && flagArgs[i + 1]) outDir = path.resolve(flagArgs[++i]);
      }
      const store = getGraphStore({ autoSyncIfEmpty: true });
      const cStore = standards.createCodeStore();
      const repoRoot = path.resolve(__dirname, "..");
      const compile = (knownIds = {}) =>
        wcs.compileContextBundle({
          store,
          codeStore: cStore && cStore.isAvailable() ? cStore : null,
          repoDir: repoRoot,
          privacyMax: "private",
          knownIds,
        });
      const initialIds = wcs.loadSyncState();
      const initialBundle = compile({
        folderId: initialIds.folderId,
        sheets: Object.fromEntries(Object.entries(initialIds.sheets || {}).map(([k, v]) => [k, v && v.sheetId])),
        docs: Object.fromEntries(Object.entries(initialIds.docs || {}).map(([k, v]) => [k, v && v.fileId])),
      });
      const out = await wcs.publishContextBundle({
        bundle: initialBundle,
        recompileWithIds: (ids) => compile(ids),
        dryRun,
        force,
        includeDocs,
        includeSheets,
        outDir,
      });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (sub === "sync") {
      const live = !subArgs.includes("--offline");
      const out = await syncGraph({ live });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    const store = getGraphStore({ autoSyncIfEmpty: true });
    if (sub === "summary") {
      console.log(JSON.stringify(store.summary(), null, 2));
      return;
    }
    if (sub === "discourse") {
      const { standards } = require("../shared/knowledge-graph");
      const mode = (subArgs[0] && !subArgs[0].startsWith("--") ? subArgs[0] : "stats").toLowerCase();
      const dStore = standards.createDiscourseStore();
      if (mode === "subgraphs") {
        console.log(JSON.stringify({ ok: true, subgraphs: dStore.listSubgraphs() }, null, 2));
        return;
      }
      if (mode === "extract") {
        const { spawnSync } = require("child_process");
        const scriptPath = path.resolve(__dirname, "..", "scripts", "extract-discourse.js");
        const r = spawnSync(process.execPath, [scriptPath, ...subArgs.slice(1)], { stdio: "inherit" });
        if (r.status !== 0) process.exit(r.status || 1);
        return;
      }
      console.log(JSON.stringify({ ok: true, stats: dStore.getStats(), subgraphs: dStore.listSubgraphs() }, null, 2));
      return;
    }
    if (sub === "capabilities") {
      const { standards } = require("../shared/knowledge-graph");
      const cap = standards.capabilitySummarizer;
      const mode = (subArgs[0] && !subArgs[0].startsWith("--") ? subArgs[0] : "list").toLowerCase();
      const flagArgs = subArgs[0] && !subArgs[0].startsWith("--") ? subArgs.slice(1) : subArgs;
      const cStore = standards.createCodeStore();
      const dStore = standards.createDiscourseStore();
      const repoRoot = path.resolve(__dirname, "..");
      const sq = store._sqliteStore;
      if (mode === "show") {
        const ownerId = flagArgs[0];
        if (!ownerId) throw new Error("Usage: clusterctl graph capabilities show <ownerId>");
        const rec = sq && typeof sq.getCapabilitySummary === "function" ? sq.getCapabilitySummary(ownerId) : null;
        if (!rec) throw new Error(`No capability card found for '${ownerId}' (run 'clusterctl graph capabilities build')`);
        console.log(JSON.stringify({ ok: true, ...rec }, null, 2));
        return;
      }
      if (mode === "atlas") {
        const recs = sq && typeof sq.listCapabilitySummaries === "function" ? sq.listCapabilitySummaries() : [];
        const cards = recs.map((r) => r.capabilityCard).filter(Boolean);
        console.log(JSON.stringify({ ok: true, atlas: cap.buildCapabilityAtlas(cards) }, null, 2));
        return;
      }
      if (mode === "build") {
        const force = flagArgs.includes("--force");
        const doEmbed = flagArgs.includes("--embed");
        const includeIntegrations = !flagArgs.includes("--no-integrations");
        let llmMode = "deterministic";
        const mIdx = flagArgs.indexOf("--mode");
        if (mIdx >= 0 && flagArgs[mIdx + 1]) llmMode = flagArgs[mIdx + 1];
        const agyExtractor = llmMode === "agy" || llmMode === "auto" ? standards.gumbridge.createAgyJsonExtractor() : null;
        const out = await cap.buildAllCapabilityCards({
          store,
          codeStore: cStore.isAvailable() ? cStore : null,
          discourseStore: dStore.isAvailable() ? dStore : null,
          repoRoot,
          agyExtractor,
          mode: llmMode,
          force,
          includeIntegrations,
          persist: true,
        });
        let embedResult = null;
        if (doEmbed) {
          const { createLocalAiClient } = require("../shared/app-kit/local-ai");
          const localAi = createLocalAiClient();
          embedResult = await standards.semantic.embedCapabilityVectors(store, localAi, {
            cards: out.cards,
            force,
          });
        }
        console.log(
          JSON.stringify(
            {
              ok: out.ok,
              built: out.built,
              cached: out.cached,
              total: out.total,
              families: Object.fromEntries(Object.entries(out.atlas.families).map(([k, v]) => [k, v.length])),
              embed: embedResult,
            },
            null,
            2
          )
        );
        return;
      }
      const recs = sq && typeof sq.listCapabilitySummaries === "function" ? sq.listCapabilitySummaries() : [];
      console.log(
        JSON.stringify(
          {
            ok: true,
            count: recs.length,
            cards: recs.map((r) => ({
              ownerId: r.ownerId,
              kind: r.kind,
              summarizer: r.summarizer,
              oneLiner: r.capabilityCard && r.capabilityCard.oneLiner,
              providesCount: (r.capabilityCard && r.capabilityCard.providesPrimitives && r.capabilityCard.providesPrimitives.length) || 0,
              needsCount: (r.capabilityCard && r.capabilityCard.consumesNeeds && r.capabilityCard.consumesNeeds.length) || 0,
              transports: (r.capabilityCard && r.capabilityCard.transports) || [],
            })),
          },
          null,
          2
        )
      );
      return;
    }
    if (sub === "combos") {
      const { standards } = require("../shared/knowledge-graph");
      const cap = standards.capabilitySummarizer;
      const be = standards.bridgeExplorer;
      const mode = (subArgs[0] && !subArgs[0].startsWith("--") ? subArgs[0] : "list").toLowerCase();
      const flagArgs = subArgs[0] && !subArgs[0].startsWith("--") ? subArgs.slice(1) : subArgs;
      const sq = store._sqliteStore;
      const cStore = standards.createCodeStore();
      const dStore = standards.createDiscourseStore();
      const repoRoot = path.resolve(__dirname, "..");

      const loadCards = async (includeIntegrations = false) => {
        const stored = sq && typeof sq.listCapabilitySummaries === "function" ? sq.listCapabilitySummaries() : [];
        if (stored.length > 0) {
          return stored
            .filter((r) => includeIntegrations || r.kind === "app" || r.kind === "shared_lib")
            .map((r) => r.capabilityCard)
            .filter(Boolean);
        }
        const built = await cap.buildAllCapabilityCards({
          store,
          codeStore: cStore.isAvailable() ? cStore : null,
          discourseStore: dStore.isAvailable() ? dStore : null,
          repoRoot,
          mode: "deterministic",
          includeIntegrations,
          persist: true,
        });
        return built.cards;
      };

      if (mode === "show") {
        const id = flagArgs[0];
        if (!id) throw new Error("Usage: clusterctl graph combos show <id>");
        const p = sq && typeof sq.getBridgeProposal === "function" ? sq.getBridgeProposal(id) : null;
        if (!p) throw new Error(`Unknown combo proposal '${id}'`);
        console.log(JSON.stringify({ ok: true, proposal: p }, null, 2));
        return;
      }
      if (mode === "accept" || mode === "dismiss" || mode === "shortlist") {
        const id = flagArgs[0];
        if (!id) throw new Error(`Usage: clusterctl graph combos ${mode} <id> [note]`);
        const note = flagArgs.slice(1).join(" ").trim();
        console.log(JSON.stringify(be.recordComboFeedback(store, id, { status: mode, feedbackNote: note }), null, 2));
        return;
      }
      if (mode === "benchmark") {
        const includeIntegrations = flagArgs.includes("--include-integrations");
        const cards = await loadCards(includeIntegrations);
        const vs = standards.semantic.createVectorStore(
          store.filePath ? store.filePath.replace(/\.json$/i, "") + ".vectors.json" : null,
          { sqliteStore: sq || null }
        );
        const out = be.runRetrodictionBenchmark({
          store,
          codeStore: cStore.isAvailable() ? cStore : null,
          discourseStore: dStore.isAvailable() ? dStore : null,
          cards,
          vectorStore: vs,
        });
        console.log(JSON.stringify(out, null, 2));
        return;
      }
      if (mode === "explore") {
        const includeIntegrations = flagArgs.includes("--include-integrations");
        const includeExisting = flagArgs.includes("--include-existing");
        let top = 20;
        let ownerFilter = null;
        let synthMode = "deterministic";
        const tIdx = flagArgs.indexOf("--top");
        if (tIdx >= 0 && flagArgs[tIdx + 1]) top = Math.max(1, parseInt(flagArgs[tIdx + 1], 10) || 20);
        const oIdx = flagArgs.indexOf("--owner");
        if (oIdx >= 0 && flagArgs[oIdx + 1]) ownerFilter = flagArgs[oIdx + 1];
        const mIdx = flagArgs.indexOf("--mode");
        if (mIdx >= 0 && flagArgs[mIdx + 1]) synthMode = flagArgs[mIdx + 1];

        const cards = await loadCards(includeIntegrations);
        const vs = standards.semantic.createVectorStore(
          store.filePath ? store.filePath.replace(/\.json$/i, "") + ".vectors.json" : null,
          { sqliteStore: sq || null }
        );
        const agyExtractor = synthMode === "agy" || synthMode === "auto" ? standards.gumbridge.createAgyJsonExtractor() : null;
        const out = await be.exploreBridgeCombos({
          store,
          codeStore: cStore.isAvailable() ? cStore : null,
          discourseStore: dStore.isAvailable() ? dStore : null,
          cards,
          vectorStore: vs,
          agyExtractor,
          mode: synthMode,
          top,
          ownerFilter,
          includeExisting,
          persist: true,
        });
        console.log(JSON.stringify(out, null, 2));
        return;
      }
      const list = sq && typeof sq.listBridgeProposals === "function" ? sq.listBridgeProposals({ limit: 50 }) : [];
      console.log(JSON.stringify({ ok: true, count: list.length, proposals: list }, null, 2));
      return;
    }
    if (sub === "versions") {
      console.log(JSON.stringify(store.getVersionReport(), null, 2));
      return;
    }
    if (sub === "growth") {
      console.log(JSON.stringify(store.getGrowthHistory(30), null, 2));
      return;
    }
    if (sub === "audit") {
      console.log(JSON.stringify(store.buildAuditReport(), null, 2));
      return;
    }
    if (sub === "questions" || sub === "proposals") {
      const inf = store.state.inferences || {};
      console.log(
        JSON.stringify(
          {
            contradictions: inf.contradictions || [],
            proposals: inf.proposals || [],
            questions: inf.questions || [],
          },
          null,
          2
        )
      );
      return;
    }
    if (sub === "accept") {
      const proposalId = subArgs[0];
      if (!proposalId) throw new Error("Usage: clusterctl graph accept <proposalId> [optionIndex]");
      const optIdx = subArgs[1] !== undefined ? parseInt(subArgs[1], 10) || 0 : 0;
      console.log(JSON.stringify(store.acceptProposal(proposalId, optIdx), null, 2));
      return;
    }
    if (sub === "dismiss") {
      const proposalId = subArgs[0];
      if (!proposalId) throw new Error("Usage: clusterctl graph dismiss <proposalId>");
      console.log(JSON.stringify(store.dismissProposal(proposalId), null, 2));
      return;
    }
    if (sub === "curate") {
      const nodeId = subArgs[0];
      if (!nodeId) throw new Error("Usage: clusterctl graph curate <nodeId> [--room ID] [--verify] [--note TEXT] [--alias a,b]");
      const patch = {};
      for (let i = 1; i < subArgs.length; i++) {
        if (subArgs[i] === "--room" && subArgs[i + 1]) patch.roomId = subArgs[++i];
        else if (subArgs[i] === "--verify") patch.verified = true;
        else if (subArgs[i] === "--note" && subArgs[i + 1]) patch.notes = subArgs[++i];
        else if (subArgs[i] === "--alias" && subArgs[i + 1]) patch.aliases = subArgs[++i];
        else if (subArgs[i] === "--label" && subArgs[i + 1]) patch.label = subArgs[++i];
      }
      console.log(JSON.stringify(store.patchNodeOverride(nodeId, patch), null, 2));
      return;
    }
    if (sub === "schema") {
      const { standards } = require("../shared/knowledge-graph");
      console.log(
        JSON.stringify(
          {
            ok: true,
            ...standards.schemaRegistry.describe(),
            collectors: standards.collectorRegistry.listCollectors(),
          },
          null,
          2
        )
      );
      return;
    }
    if (sub === "discourse") {
      const { standards } = require("../shared/knowledge-graph");
      const dStore = standards.createDiscourseStore();
      const dAct = subArgs[0] || "status";
      if (dAct === "status") {
        console.log(
          JSON.stringify(
            {
              ok: true,
              storage: store.getStorageStats(),
              discourse: dStore.getStats(),
              docs: dStore.listDocs({ limit: 30 }),
              federation: dStore.federatedJoinWithCore(store.dbPath, { limit: 30 }),
            },
            null,
            2
          )
        );
        return;
      }
      if (dAct === "doc") {
        const docId = subArgs[1];
        if (!docId) throw new Error("Usage: clusterctl graph discourse doc <docId>");
        console.log(JSON.stringify(dStore.getDoc(docId) || { ok: false, error: "Not found" }, null, 2));
        return;
      }
      if (dAct === "search") {
        const q = subArgs.slice(1).join(" ").trim();
        console.log(JSON.stringify({ ok: true, query: q, hits: dStore.searchDiscourse(q, { limit: 15 }) }, null, 2));
        return;
      }
      throw new Error(`Unknown graph discourse subcommand '${dAct}' (use status|doc|search)`);
    }
    if (sub === "code") {
      const { standards } = require("../shared/knowledge-graph");
      const cStore = standards.createCodeStore();
      const dStore = standards.createDiscourseStore();
      const cAct = subArgs[0] || "status";
      if (cAct === "status") {
        console.log(
          JSON.stringify(
            {
              ok: true,
              code: cStore.getStats(),
              taxonomy: standards.codeBridge.CODE_BRIDGE_TAXONOMY,
              federation: cStore.federatedJoinWithCore(store.dbPath, { limit: 30 }),
            },
            null,
            2
          )
        );
        return;
      }
      if (cAct === "index") {
        const repoRoot = path.resolve(__dirname, "..");
        const indexed = standards.codeBridge.indexCodebase({
          rootDir: repoRoot,
          discourseStore: dStore.isAvailable() ? dStore : null,
        });
        const saved = cStore.replaceIndex(indexed);
        console.log(JSON.stringify({ ok: saved.ok, durationMs: indexed.meta.durationMs, stats: saved.stats }, null, 2));
        return;
      }
      if (cAct === "search") {
        const q = subArgs.slice(1).join(" ").trim();
        console.log(JSON.stringify({ ok: true, query: q, hits: cStore.searchCode(q, { limit: 20 }) }, null, 2));
        return;
      }
      if (cAct === "file") {
        const fp = subArgs[1];
        if (!fp) throw new Error("Usage: clusterctl graph code file <repo-relative-path>");
        console.log(JSON.stringify(cStore.getFileDetail(fp) || { ok: false, error: "File not indexed" }, null, 2));
        return;
      }
      if (cAct === "impact") {
        const target = subArgs[1];
        if (!target) throw new Error("Usage: clusterctl graph code impact <file|symbol|route|table|owner>");
        console.log(JSON.stringify({ ok: true, ...cStore.traceCodeImpact(target, { maxDepth: 4 }) }, null, 2));
        return;
      }
      if (cAct === "bridges") {
        const kind = subArgs[1] || null;
        console.log(
          JSON.stringify({ ok: true, bridges: cStore.listBridges({ bridgeKind: kind, limit: 50 }) }, null, 2)
        );
        return;
      }
      if (cAct === "audit") {
        const refresh = subArgs.includes("--refresh");
        let audit = !refresh ? cStore.getContractAudit() : null;
        if (!audit) {
          const repoRoot = path.resolve(__dirname, "..");
          const indexed = standards.codeBridge.indexCodebase({
            rootDir: repoRoot,
            discourseStore: dStore.isAvailable() ? dStore : null,
          });
          audit = indexed.contractAudit || null;
          if (audit) cStore.saveContractAudit(audit);
        }
        console.log(JSON.stringify({ ok: true, audit }, null, 2));
        return;
      }
      if (cAct === "embed") {
        const { execFileSync } = require("child_process");
        const script = path.resolve(__dirname, "..", "scripts", "index-code-graph.js");
        const passArgs = [script, "--embed"];
        if (subArgs.includes("--force")) passArgs.push("--force");
        if (subArgs.includes("--no-index")) passArgs.push("--embed-only");
        const out = execFileSync(process.execPath, passArgs, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
        process.stdout.write(out);
        return;
      }
      throw new Error(`Unknown graph code subcommand '${cAct}' (use status|index|search|file|impact|bridges|audit|embed)`);
    }
    if (sub === "export") {
      const { standards } = require("../shared/knowledge-graph");
      let format = "json";
      let privacyMax = "vault";
      let namespace = null;
      let outPath = null;
      for (let i = 0; i < subArgs.length; i++) {
        if (subArgs[i] === "--format" && subArgs[i + 1]) format = subArgs[++i];
        else if (subArgs[i] === "--privacy" && subArgs[i + 1]) privacyMax = subArgs[++i];
        else if (subArgs[i] === "--namespace" && subArgs[i + 1]) namespace = subArgs[++i];
        else if (subArgs[i] === "--out" && subArgs[i + 1]) outPath = subArgs[++i];
      }
      store.ensureLoaded();
      const exported = standards.exportGraph(store.state, format, {
        privacyMax,
        namespace,
        includeRetired: format === "json",
      });
      if (outPath) {
        fs.writeFileSync(outPath, exported.body, "utf8");
        console.log(
          JSON.stringify(
            {
              ok: true,
              outPath,
              format: exported.format,
              nodeCount: exported.nodeCount,
              edgeCount: exported.edgeCount,
            },
            null,
            2
          )
        );
      } else {
        process.stdout.write(exported.body);
      }
      return;
    }
    if (sub === "embed") {
      const { standards } = require("../shared/knowledge-graph");
      const { createLocalAiClient } = require("../shared/app-kit");
      let limit = 1500;
      const force = subArgs.includes("--force");
      for (let i = 0; i < subArgs.length; i++) {
        if (subArgs[i] === "--limit" && subArgs[i + 1]) limit = Math.max(1, parseInt(subArgs[++i], 10) || 1500);
      }
      store.ensureLoaded();
      const out = await standards.semantic.embedGraphNodes(store, createLocalAiClient(), { limit, force });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (sub === "search") {
      const { standards } = require("../shared/knowledge-graph");
      const { createLocalAiClient } = require("../shared/app-kit");
      let privacyMax = "lan";
      let tokenBudget = 800;
      let namespaces = null;
      const qParts = [];
      for (let i = 0; i < subArgs.length; i++) {
        if (subArgs[i] === "--privacy" && subArgs[i + 1]) privacyMax = subArgs[++i];
        else if (subArgs[i] === "--budget" && subArgs[i + 1]) tokenBudget = Math.max(100, parseInt(subArgs[++i], 10) || 800);
        else if (subArgs[i] === "--namespace" && subArgs[i + 1]) namespaces = subArgs[++i].split(",").map((s) => s.trim()).filter(Boolean);
        else if (subArgs[i] !== "--json") qParts.push(subArgs[i]);
      }
      const queryText = qParts.join(" ").trim();
      if (!queryText) throw new Error("Usage: clusterctl graph search <query...> [--privacy P] [--budget N] [--namespace N]");
      store.ensureLoaded();
      const res = await standards.semantic.semanticContextSearch(store, queryText, {
        localAi: createLocalAiClient(),
        privacyMax,
        namespaces,
        tokenBudget,
        surface: "cli-search",
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "context") {
      let privacyMax = "lan";
      let tokenBudget = 1200;
      let namespaces = null;
      let surface = "cli";
      const qParts = [];
      for (let i = 0; i < subArgs.length; i++) {
        if (subArgs[i] === "--privacy" && subArgs[i + 1]) privacyMax = subArgs[++i];
        else if (subArgs[i] === "--budget" && subArgs[i + 1]) tokenBudget = Math.max(100, parseInt(subArgs[++i], 10) || 1200);
        else if (subArgs[i] === "--namespace" && subArgs[i + 1]) namespaces = subArgs[++i].split(",").map((s) => s.trim()).filter(Boolean);
        else if (subArgs[i] === "--surface" && subArgs[i + 1]) surface = subArgs[++i];
        else if (subArgs[i] !== "--json") qParts.push(subArgs[i]);
      }
      const res = store.compileContext({
        query: qParts.join(" "),
        surface,
        namespaces,
        privacyMax,
        tokenBudget,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "query") {
      let type = null;
      let room = null;
      let host = null;
      let tag = null;
      let lifecycle = null;
      let activeOnly = false;
      let limit = 50;
      const qParts = [];
      for (let i = 0; i < subArgs.length; i++) {
        if (subArgs[i] === "--type" && subArgs[i + 1]) type = subArgs[++i];
        else if (subArgs[i] === "--room" && subArgs[i + 1]) room = subArgs[++i];
        else if (subArgs[i] === "--host" && subArgs[i + 1]) host = subArgs[++i];
        else if (subArgs[i] === "--tag" && subArgs[i + 1]) tag = subArgs[++i];
        else if (subArgs[i] === "--lifecycle" && subArgs[i + 1]) lifecycle = subArgs[++i];
        else if (subArgs[i] === "--active-only") activeOnly = true;
        else if (subArgs[i] === "--limit" && subArgs[i + 1]) limit = Math.max(1, parseInt(subArgs[++i], 10) || 50);
        else if (subArgs[i] !== "--json") qParts.push(subArgs[i]);
      }
      const nodes = store.findNodes({ type, room, host, tag, lifecycle, activeOnly, limit, query: qParts.join(" ") || null });
      console.log(JSON.stringify({ count: nodes.length, nodes }, null, 2));
      return;
    }
    if (sub === "neighbors") {
      const nodeId = subArgs[0];
      if (!nodeId) throw new Error("Usage: clusterctl graph neighbors <nodeId> [--depth N]");
      let depth = 1;
      const idx = subArgs.indexOf("--depth");
      if (idx >= 0 && subArgs[idx + 1]) depth = parseInt(subArgs[idx + 1], 10) || 1;
      console.log(JSON.stringify(store.neighbors(nodeId, { depth }), null, 2));
      return;
    }
    if (sub === "impact") {
      const nodeId = subArgs[0];
      if (!nodeId) throw new Error("Usage: clusterctl graph impact <nodeId>");
      console.log(JSON.stringify(store.impactAnalysis(nodeId), null, 2));
      return;
    }
    if (sub === "actions") {
      console.log(JSON.stringify(store.listActions({ query: subArgs.join(" ") || null }), null, 2));
      return;
    }
    if (sub === "resolve") {
      const intent = subArgs.join(" ");
      if (!intent) throw new Error("Usage: clusterctl graph resolve <intent...>");
      console.log(JSON.stringify(store.resolveAction(intent), null, 2));
      return;
    }
    if (sub === "run") {
      const dryRun = subArgs.includes("--dry-run");
      const confirmCritical = subArgs.includes("--confirm-critical");
      const intent = subArgs.filter((a) => a !== "--dry-run" && a !== "--confirm-critical").join(" ");
      if (!intent) throw new Error("Usage: clusterctl graph run <intent...> [--dry-run] [--confirm-critical]");
      const out = await executeCachedAction({
        intent,
        dryRun,
        confirmCritical,
        toolExecutor: async (toolName, toolArgs) => {
          if (toolName === "cluster_media") return await callMediaApi(toolArgs);
          if (toolName === "cluster_home") return await callHomeHubApi(toolArgs);
          if (toolName === "cluster_gamepad") {
            const act = toolArgs.action || "status";
            if (act === "targets") return { ok: true, targets: listGamepadTargets() };
            if (act === "route") return await routeGamepad(toolArgs.target, { actor: "graph" });
            if (act === "mode") return await setGamepadMode(toolArgs.mode, { actor: "graph" });
            if (act === "pair") return await pairGamepad(toolArgs.node || null, { timeoutSec: toolArgs.timeoutSec || 30 });
            if (act === "test") return await testGamepad(toolArgs.target || null);
            if (act === "deploy") return await deployGamepad({ nodeIds: toolArgs.node ? [toolArgs.node] : null });
            return await getGamepadStatus();
          }
          if (toolName === "cluster_status") return await getFleetStatus(toolArgs);
          if (toolName === "cluster_doctor") return await runDoctor(toolArgs);
          if (toolName === "cluster_sync") return await syncCluster();
          if (toolName === "cluster_cleanup") return await cleanupCluster(toolArgs.target || "all");
          throw new Error(`Execute '${toolName}' via MCP server for full tool support (or use --dry-run)`);
        },
      });
      console.log(JSON.stringify(out, null, 2));
      if (!out.ok && !out.requiresConfirmation) process.exit(1);
      return;
    }
    throw new Error(`Unknown graph subcommand '${sub}'`);
  }

  if (cmd === "media") {
    const sub = rest[0] || "status";
    const subArgs = rest.slice(1);
    if (sub === "play") {
      let target = null;
      let title = null;
      let fileRel = null;
      let resume = "auto";
      for (let i = 0; i < subArgs.length; i++) {
        if (subArgs[i] === "--target" && subArgs[i + 1]) target = subArgs[++i];
        else if (subArgs[i] === "--title" && subArgs[i + 1]) title = subArgs[++i];
        else if (subArgs[i] === "--file" && subArgs[i + 1]) fileRel = subArgs[++i];
        else if (subArgs[i] === "--resume" && subArgs[i + 1]) resume = subArgs[++i];
        else if (!target && !subArgs[i].startsWith("-")) target = subArgs[i];
      }
      const out = await callMediaApi({ action: "play", target, title, fileRel, resume });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    if (sub === "control") {
      const command = subArgs[0] || "pause";
      const value = subArgs[1] !== undefined ? subArgs[1] : null;
      console.log(JSON.stringify(await callMediaApi({ action: "control", command, value }), null, 2));
      return;
    }
    if (sub === "switch-target" || sub === "switch_target") {
      const target = subArgs[0];
      if (!target) throw new Error("Usage: clusterctl media switch-target <targetId>");
      console.log(JSON.stringify(await callMediaApi({ action: "switch_target", target }), null, 2));
      return;
    }
    console.log(JSON.stringify(await callMediaApi({ action: sub }), null, 2));
    return;
  }

  if (cmd === "sound") {
    const sub = rest[0] || "status";
    const subArgs = rest.slice(1);
    let target = null;
    let trackId = null;
    let presetId = null;
    let url = null;
    let tone = null;
    let title = null;
    let chime = "pa";
    let volume = null;
    const positional = [];
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i];
      if (a === "--target" && subArgs[i + 1]) target = subArgs[++i];
      else if (a === "--track" && subArgs[i + 1]) trackId = subArgs[++i];
      else if (a === "--preset" && subArgs[i + 1]) presetId = subArgs[++i];
      else if (a === "--url" && subArgs[i + 1]) url = subArgs[++i];
      else if (a === "--tone" && subArgs[i + 1]) tone = subArgs[++i];
      else if (a === "--title" && subArgs[i + 1]) title = subArgs[++i];
      else if (a === "--chime" && subArgs[i + 1]) chime = subArgs[++i];
      else if (a === "--volume" && subArgs[i + 1]) volume = Number(subArgs[++i]);
      else positional.push(a);
    }
    if (sub === "intercom" || sub === "intercoms") {
      const icSub = positional[0] || "list";
      if (icSub === "create") {
        let icName = title || null;
        for (let i = 0; i < subArgs.length; i++) {
          if (subArgs[i] === "--name" && subArgs[i + 1]) icName = subArgs[++i];
        }
        const targetA = positional[1];
        const targetB = positional[2];
        if (!targetA || !targetB) throw new Error('Usage: clusterctl sound intercom create <targetA> <targetB> [--name "..."]');
        console.log(JSON.stringify(await callSoundCasterApi({ action: "intercom_create", targetA, targetB, name: icName, chime, volume }), null, 2));
        return;
      }
      if (icSub === "delete") {
        const channelId = positional[1];
        if (!channelId) throw new Error("Usage: clusterctl sound intercom delete <channelId>");
        console.log(JSON.stringify(await callSoundCasterApi({ action: "intercom_delete", channelId }), null, 2));
        return;
      }
      console.log(JSON.stringify(await callSoundCasterApi({ action: "intercoms" }), null, 2));
      return;
    }
    if (sub === "announce") {
      const text = positional.join(" ").trim();
      if (!text) throw new Error('Usage: clusterctl sound announce "<text>" [--target <id>] [--chime pa]');
      console.log(JSON.stringify(await callSoundCasterApi({ action: "announce", text, target, chime, volume }), null, 2));
      return;
    }
    if (sub === "play") {
      console.log(
        JSON.stringify(
          await callSoundCasterApi({
            action: "play",
            target,
            trackId,
            presetId,
            url: url || (positional[0] && /^https?:\/\//i.test(positional[0]) ? positional[0] : null),
            tone: tone || (positional[0] && !/^https?:\/\//i.test(positional[0]) ? positional[0] : null),
            title,
            volume,
          }),
          null,
          2
        )
      );
      return;
    }
    if (sub === "volume") {
      const val = positional[0] !== undefined ? Number(positional[0]) : volume;
      if (!Number.isFinite(val)) throw new Error("Usage: clusterctl sound volume <0-100> [--target <id>]");
      console.log(JSON.stringify(await callSoundCasterApi({ action: "volume", target, value: val }), null, 2));
      return;
    }
    if (sub === "mute") {
      const muted = positional[0] ? positional[0] !== "false" && positional[0] !== "0" : true;
      console.log(JSON.stringify(await callSoundCasterApi({ action: "mute", target, muted }), null, 2));
      return;
    }
    console.log(JSON.stringify(await callSoundCasterApi({ action: sub, target }), null, 2));
    return;
  }

  if (cmd === "gamepad") {
    const sub = rest[0] || "status";
    const subArgs = rest.slice(1);
    if (sub === "targets") {
      console.log(JSON.stringify({ ok: true, targets: listGamepadTargets() }, null, 2));
      return;
    }
    if (sub === "route") {
      const targetId = subArgs[0];
      if (!targetId) throw new Error("Usage: clusterctl gamepad route <nodeId>");
      console.log(JSON.stringify(await routeGamepad(targetId, { actor: "cli" }), null, 2));
      return;
    }
    if (sub === "mode") {
      const mode = subArgs[0];
      if (!mode) throw new Error("Usage: clusterctl gamepad mode <auto|manual>");
      console.log(JSON.stringify(await setGamepadMode(mode, { actor: "cli" }), null, 2));
      return;
    }
    if (sub === "pair") {
      let nodeId = null;
      let timeoutSec = 30;
      for (let i = 0; i < subArgs.length; i++) {
        if (subArgs[i] === "--timeout" && subArgs[i + 1]) timeoutSec = parseInt(subArgs[++i], 10) || 30;
        else if (!subArgs[i].startsWith("-")) nodeId = subArgs[i];
      }
      console.log(JSON.stringify(await pairGamepad(nodeId, { timeoutSec }), null, 2));
      return;
    }
    if (sub === "test") {
      const targetId = subArgs.find((a) => !a.startsWith("-")) || null;
      const out = await testGamepad(targetId);
      console.log(JSON.stringify(out, null, 2));
      if (!out.ok) process.exit(1);
      return;
    }
    if (sub === "deploy") {
      const ids = subArgs.filter((a) => !a.startsWith("-"));
      const out = await deployGamepad({ nodeIds: ids.length ? ids : null });
      console.log(JSON.stringify(out, null, 2));
      if (!out.ok) process.exit(1);
      return;
    }
    if (sub === "status") {
      console.log(JSON.stringify(await getGamepadStatus(), null, 2));
      return;
    }
    throw new Error(`Unknown gamepad subcommand '${sub}'`);
  }

  if (cmd === "home") {
    const sub = rest[0] || "overview";
    const subArgs = rest.slice(1);
    if (sub === "room") {
      console.log(JSON.stringify(await callHomeHubApi({ action: "room", room: subArgs[0] }), null, 2));
      return;
    }
    if (sub === "devices" || sub === "ha-devices") {
      let room = null;
      let device = null;
      let source = null;
      let domain = null;
      let integration = null;
      for (let i = 0; i < subArgs.length; i++) {
        if (subArgs[i] === "--room" && subArgs[i + 1]) room = subArgs[++i];
        else if (subArgs[i] === "--q" && subArgs[i + 1]) device = subArgs[++i];
        else if (subArgs[i] === "--source" && subArgs[i + 1]) source = subArgs[++i];
        else if (subArgs[i] === "--domain" && subArgs[i + 1]) domain = subArgs[++i];
        else if (subArgs[i] === "--integration" && subArgs[i + 1]) integration = subArgs[++i];
      }
      console.log(
        JSON.stringify(
          await callHomeHubApi({
            action: sub === "ha-devices" ? "ha_devices" : "devices",
            room,
            device,
            source,
            domain,
            integration,
          }),
          null,
          2
        )
      );
      return;
    }
    if (sub === "ha-service") {
      const confirmCritical = subArgs.includes("--confirm-critical");
      const clean = subArgs.filter((a) => a !== "--confirm-critical");
      const [domain, service, jsonRaw] = clean;
      if (!domain || !service) {
        throw new Error("Usage: clusterctl home ha-service <domain> <service> ['{\"entity_id\":\"...\"}'] [--confirm-critical]");
      }
      const serviceData = jsonRaw ? JSON.parse(jsonRaw) : {};
      const out = await callHomeHubApi({ action: "ha_service", domain, service, serviceData, confirmCritical });
      console.log(JSON.stringify(out, null, 2));
      if (!out.ok) process.exit(1);
      return;
    }
    if (sub === "control") {
      const confirmCritical = subArgs.includes("--confirm-critical");
      let brightness = null;
      let colorTemp = null;
      let color = null;
      let temperature = null;
      let hvacMode = null;
      let operationMode = null;
      let source = null;
      const positional = [];
      for (let i = 0; i < subArgs.length; i++) {
        const a = subArgs[i];
        if (a === "--confirm-critical") continue;
        if (a === "--brightness" && subArgs[i + 1]) brightness = Number(subArgs[++i]);
        else if (a === "--color-temp" && subArgs[i + 1]) colorTemp = Number(subArgs[++i]);
        else if (a === "--color" && subArgs[i + 1]) color = subArgs[++i];
        else if (a === "--temp" && subArgs[i + 1]) temperature = Number(subArgs[++i]);
        else if (a === "--hvac-mode" && subArgs[i + 1]) hvacMode = subArgs[++i];
        else if (a === "--operation-mode" && subArgs[i + 1]) operationMode = subArgs[++i];
        else if (a === "--source" && subArgs[i + 1]) source = subArgs[++i];
        else positional.push(a);
      }
      const [device, state] = positional;
      if (!device || (!state && !color && brightness === null && colorTemp === null && temperature === null && !hvacMode && !operationMode)) {
        throw new Error("Usage: clusterctl home control <device|entity_id> [ON|OFF|TOGGLE] [--color green] [--brightness N] [--temp N] [--confirm-critical]");
      }
      const out = await callHomeHubApi({
        action: "control",
        device,
        state: state || null,
        brightness,
        colorTemp,
        color,
        temperature,
        hvacMode,
        operationMode,
        source,
        confirmCritical,
      });
      console.log(JSON.stringify(out, null, 2));
      if (!out.ok) process.exit(1);
      return;
    }
    if (sub === "wifi") {
      const wSub = subArgs[0] || "status";
      if (wSub === "refresh") {
        console.log(JSON.stringify(await callHomeHubApi({ action: "wifi_refresh" }), null, 2));
        return;
      }
      if (wSub === "discover") {
        console.log(JSON.stringify(await callHomeHubApi({ action: "wifi_discover" }), null, 2));
        return;
      }
      if (wSub === "label") {
        const [, ip, name, roomId] = subArgs;
        if (!ip || !name) throw new Error("Usage: clusterctl home wifi label <ip> <name> [roomId]");
        console.log(JSON.stringify(await callHomeHubApi({ action: "wifi_puck_meta", ip, name, room: roomId || null }), null, 2));
        return;
      }
      console.log(JSON.stringify(await callHomeHubApi({ action: "wifi" }), null, 2));
      return;
    }
    console.log(JSON.stringify(await callHomeHubApi({ action: sub }), null, 2));
    return;
  }

  if (cmd === "e2e") {
    const sub = rest[0] || "status";
    const subArgs = rest.slice(1);
    const asJson = subArgs.includes("--json");
    let nodes = null;
    let phonesOnly = false;
    let force = false;
    let repoPath = null;
    let workers = null;
    let localWorkers = null;
    let maxTempC = null;
    let minRamMB = null;
    let changed = false;
    let e2eOnly = false;
    let grep = null;
    let noMerge = false;
    const specs = [];

    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i];
      if (a === "--json") continue;
      if (a === "--phones-only") { phonesOnly = true; continue; }
      if (a === "--force") { force = true; continue; }
      if (a === "--changed") { changed = true; continue; }
      if (a === "--e2e-only") { e2eOnly = true; continue; }
      if (a === "--no-merge") { noMerge = true; continue; }
      if (a === "--nodes" && subArgs[i + 1]) { nodes = subArgs[++i].split(",").map((s) => s.trim()).filter(Boolean); continue; }
      if (a === "--repo" && subArgs[i + 1]) { repoPath = subArgs[++i]; continue; }
      if (a === "--workers" && subArgs[i + 1]) { workers = parseInt(subArgs[++i], 10); continue; }
      if (a === "--local-workers" && subArgs[i + 1]) { localWorkers = parseInt(subArgs[++i], 10); continue; }
      if (a === "--max-temp" && subArgs[i + 1]) { maxTempC = parseFloat(subArgs[++i]); continue; }
      if (a === "--min-ram-mb" && subArgs[i + 1]) { minRamMB = parseInt(subArgs[++i], 10); continue; }
      if (a === "--grep" && subArgs[i + 1]) { grep = subArgs[++i]; continue; }
      if (!a.startsWith("-")) specs.push(a);
    }

    if (sub === "setup") {
      const out = await provisionAndroidE2eNodes({ nodes, force });
      console.log(JSON.stringify(out, null, 2));
      if (!out.ok) process.exit(1);
      return;
    }

    if (sub === "status") {
      const pool = await getE2ePoolStatus({
        nodes,
        phonesOnly,
        ...(workers != null ? { workers } : {}),
        ...(localWorkers != null ? { localWorkers } : {}),
        ...(maxTempC != null ? { maxTempC } : {}),
        ...(minRamMB != null ? { minRamMB } : {}),
      });
      if (asJson) {
        console.log(JSON.stringify(pool, null, 2));
        return;
      }
      console.log(`E2E Pool: totalWorkers=${pool.totalWorkers} | readyAndroid=${pool.readyNodes.length}/${pool.androidNodes.length}`);
      console.log(`  local (${pool.local.nodeId}): enabled=${pool.local.enabled} workers=${pool.local.workers} port=${pool.local.port} port3000Free=${pool.local.port3000Free}`);
      for (const n of pool.androidNodes) {
        const sing = n.singletons.length ? ` singletons=[${n.singletons.join(",")}]` : "";
        const reason = n.skipReason ? ` skip=${n.skipReason}` : "";
        const ver = n.chromiumVersion ? ` (${n.chromiumVersion})` : "";
        console.log(`  ${n.nodeId.padEnd(20)} ready=${String(n.ready).padEnd(5)} w=${n.workers} ram=${n.availMB}MB temp=${n.tempC ?? "-"}C${sing}${reason}${ver}`);
      }
      return;
    }

    if (sub === "run") {
      const out = await runDistributedE2e({
        repoPath,
        phonesOnly,
        nodes,
        ...(workers != null ? { workers } : {}),
        ...(localWorkers != null ? { localWorkers } : {}),
        ...(maxTempC != null ? { maxTempC } : {}),
        ...(minRamMB != null ? { minRamMB } : {}),
        changed,
        e2eOnly,
        grep,
        noMerge,
        json: asJson,
        specs,
      });
      if (asJson) console.log(JSON.stringify(out, null, 2));
      if (!out.ok) process.exit(out.exitCode || 1);
      return;
    }

    throw new Error(`Unknown e2e subcommand '${sub}' (expected status|setup|run)`);
  }

  if (cmd === "drive") {
    await handleDriveCommand(rest);
    return;
  }

  if (cmd === "blog") {
    await handleBlogCommand(rest);
    return;
  }

  if (cmd === "video") {
    await handleVideoCommand(rest);
    return;
  }

  if (cmd === "llm") {
    await handleLlmCommand(rest);
    return;
  }

  if (cmd === "browser") {
    await handleBrowserCommand(rest);
    return;
  }

  if (cmd === "test" || cmd === "audit" || cmd === "smoke" || cmd === "scaffold" || cmd === "eval" || cmd === "twin" || cmd === "voice-pack" || cmd === "voice" || cmd === "civic" || cmd === "civic-voice" || cmd === "cel" || cmd === "b2e") {
    const scriptMap = {
      test: "run-tests.js",
      audit: "audit-repo.js",
      smoke: "ui-smoke.mjs",
      scaffold: "scaffold-app.js",
      eval: "ai-eval.js",
      twin: "user-twin.js",
      "voice-pack": "voice-pack.js",
      voice: "voice-pack.js",
      civic: "civic-voice.js",
      "civic-voice": "civic-voice.js",
      cel: "cel-factory.mjs",
      b2e: "b2e-cli.js",
    };
    const scriptName = scriptMap[cmd];
    const scriptPath = path.join(REPO_ROOT, "scripts", scriptName);
    const res = spawnSync(process.execPath, [scriptPath, ...rest], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    process.exit(res.status ?? 1);
  }

  if (cmd === "dashboard") {
    let port = 9090;
    let host = "127.0.0.1";
    const portIdx = rest.indexOf("--port");
    if (portIdx >= 0 && rest[portIdx + 1]) port = parseInt(rest[portIdx + 1], 10) || 9090;
    const hostIdx = rest.indexOf("--host");
    if (hostIdx >= 0 && rest[hostIdx + 1]) host = rest[hostIdx + 1];
    startDashboard(port, host);
    return;
  }

  printUsage();
  process.exit(1);
}

main().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
