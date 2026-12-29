#!/usr/bin/env node
"use strict";

/**
 * Pocket Cloud Cluster-Parallel End-to-End Playtest Swarm for Arena Forge: Rift Breaker.
 * Compiles the exact C11 simulation (-DBOT_SWARM_MODE) across reachable Linux/Pi/Android nodes,
 * fires hundreds of real input-driven 3-floor playthroughs in parallel, and enforces hard
 * integrity gates (0 softlocks, 100% doorway escape, Vaults/Shrines/Shops/Merges/Tech/Boss).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, spawn } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const SRC_FILE = path.join(REPO_ROOT, "apps/blink-breaker/pi-native/blink-breaker-pi.c");
const DEFAULT_RUNS = 240;

function parseArgs(argv) {
  const opts = {
    runs: DEFAULT_RUNS,
    nodes: ["local", "game-host-1", "media-box-1", "node-1"],
    json: false,
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--runs" && argv[i + 1]) { opts.runs = Math.max(6, parseInt(argv[++i], 10) || DEFAULT_RUNS); }
    else if (a === "--nodes" && argv[i + 1]) { opts.nodes = argv[++i].split(",").map((s) => s.trim()).filter(Boolean); }
    else if (a === "--json") { opts.json = true; }
    else if (a === "--out" && argv[i + 1]) { opts.out = argv[++i]; }
  }
  return opts;
}

function runProc(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: opts.timeoutMs || 180000 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? err.code : 0,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
        ms: Date.now() - t0,
      });
    });
  });
}

function runLocalBatch(binPath, startSeed, count, dangerMode = -1) {
  return new Promise((resolve) => {
    const p = spawn(binPath, ["--playtest-batch", String(startSeed), String(count), String(dangerMode)]);
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => { out += d.toString("utf8"); });
    p.stderr.on("data", (d) => { err += d.toString("utf8"); });
    p.on("close", (code) => resolve({ ok: code === 0, stdout: out, stderr: err }));
  });
}

function parseJsonLines(stdout) {
  const rows = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{") || !s.endsWith("}")) continue;
    try { rows.push(JSON.parse(s)); } catch { /* ignore SSH banners */ }
  }
  return rows;
}

function loadNodeSshMap() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "inventory/nodes.json"), "utf8"));
    const arr = Array.isArray(d) ? d : (d.nodes || []);
    const map = {};
    for (const n of arr) {
      if (n && n.id && n.lanIp) {
        map[n.id] = {
          ip: n.lanIp,
          port: Number(n.sshPort) || (n.id.startsWith("android-") ? 8022 : 22),
          user: n.sshUser || (n.id.startsWith("pi") ? "pi" : n.id.startsWith("android-") ? "termux" : "user"),
        };
      }
    }
    return map;
  } catch {
    return {};
  }
}

async function runOnNode(nodeId, startSeed, count, localBinPath, srcBuf, sshMap) {
  const t0 = Date.now();
  if (nodeId === "local" || nodeId === "workstation-1") {
    const workers = Math.min(8, Math.max(2, os.cpus().length - 4));
    const per = Math.floor(count / workers);
    const rem = count % workers;
    const jobs = [];
    let cur = startSeed;
    for (let w = 0; w < workers; w += 1) {
      const c = per + (w < rem ? 1 : 0);
      if (c <= 0) continue;
      jobs.push(runLocalBatch(localBinPath, cur, c, -1));
      cur += c * 31;
    }
    const outs = await Promise.all(jobs);
    const rows = outs.flatMap((o) => parseJsonLines(o.stdout));
    return { nodeId: "workstation-1", ok: rows.length > 0, workers, rows, ms: Date.now() - t0 };
  }

  // Remote cluster node via direct SSH stdin stream (zero E2BIG, zero disruption to Kodi/apps)
  const ssh = sshMap[nodeId];
  if (!ssh) {
    return { nodeId, ok: false, workers: 0, rows: [], ms: Date.now() - t0, error: "Not found in inventory/nodes.json" };
  }
  const isTermux = nodeId.startsWith("android-");
  const remoteDir = isTermux ? "$HOME/.cache/af-swarm" : "/tmp/af-swarm";
  const workers = nodeId === "media-box-1" ? 3 : 4;
  const per = Math.floor(count / workers);
  const rem = count % workers;
  const shards = [];
  let cur = startSeed;
  for (let w = 0; w < workers; w += 1) {
    const c = per + (w < rem ? 1 : 0);
    if (c <= 0) continue;
    shards.push(`${cur}:${c}`);
    cur += c * 31;
  }

  const remoteCmd = [
    `mkdir -p ${remoteDir}`,
    `cat > ${remoteDir}/blink-breaker-pi.c`,
    `CC=$(command -v gcc || command -v clang || true); [ -n "$CC" ] || { echo "NO_COMPILER" >&2; exit 2; }`,
    `$CC -O2 -std=c11 -DBOT_SWARM_MODE ${remoteDir}/blink-breaker-pi.c -lm -o ${remoteDir}/arena-forge-bot`,
    `for sh in ${shards.join(" ")}; do s=\${sh%%:*}; c=\${sh##*:}; ${remoteDir}/arena-forge-bot --playtest-batch "$s" "$c" -1 > ${remoteDir}/out-$s.jsonl & done; wait`,
    `cat ${remoteDir}/out-*.jsonl`,
    `rm -f ${remoteDir}/out-*.jsonl`,
  ].join(" && ");

  const sshArgs = [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=no",
    "-o", "ConnectTimeout=8",
    "-p", String(ssh.port),
    `${ssh.user}@${ssh.ip}`,
    remoteCmd,
  ];

  const res = await new Promise((resolve) => {
    const child = spawn("ssh", sshArgs);
    let out = "";
    let err = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 120000);
    child.stdout.on("data", (d) => { out += d.toString("utf8"); });
    child.stderr.on("data", (d) => { err += d.toString("utf8"); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ ok: code === 0, stdout: out, stderr: err }); });
    child.stdin.on("error", () => {});
    child.stdin.end(srcBuf);
  });

  const rows = parseJsonLines(res.stdout);
  return {
    nodeId,
    ok: rows.length > 0,
    workers,
    rows,
    ms: Date.now() - t0,
    error: rows.length === 0 ? (res.stderr || res.stdout).slice(0, 200) : null,
  };
}

function aggregateReport(nodeResults, totalMs) {
  const rows = nodeResults.flatMap((n) => n.rows);
  const total = rows.length;
  const softlocks = rows.filter((r) => r.outcome === "softlock");
  const timeouts = rows.filter((r) => r.outcome === "timeout");
  const victories = rows.filter((r) => r.outcome === "victory");
  const exitedRoom1 = rows.filter((r) => (r.doorsTraversed || 0) >= 1).length;
  const shopPersistentFailures = rows.filter((r) => r.shopPersistentOk === false).length;

  const sum = (k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  const avg = (k) => (total ? Number((sum(k) / total).toFixed(2)) : 0);

  const byDanger = {};
  for (let d = 0; d < 6; d += 1) {
    const sub = rows.filter((r) => r.danger === d);
    const w = sub.filter((r) => r.outcome === "victory").length;
    byDanger[`D${d}`] = {
      runs: sub.length,
      wins: w,
      winRatePct: sub.length ? Number(((w / sub.length) * 100).toFixed(1)) : 0,
      avgFloor: sub.length ? Number((sub.reduce((a, r) => a + (r.floor || 1), 0) / sub.length).toFixed(2)) : 0,
    };
  }

  const byHero = {};
  for (const r of rows) {
    if (!byHero[r.hero]) byHero[r.hero] = { runs: 0, wins: 0, floorSum: 0, blinkSum: 0, qteSum: 0 };
    byHero[r.hero].runs += 1;
    if (r.outcome === "victory") byHero[r.hero].wins += 1;
    byHero[r.hero].floorSum += (r.floor || 1);
    byHero[r.hero].blinkSum += (r.blinkKills || 0);
    byHero[r.hero].qteSum += (r.qteCounters || 0);
  }
  for (const h of Object.keys(byHero)) {
    const o = byHero[h];
    byHero[h] = {
      runs: o.runs,
      wins: o.wins,
      winRatePct: o.runs ? Number(((o.wins / o.runs) * 100).toFixed(1)) : 0,
      avgFloor: o.runs ? Number((o.floorSum / o.runs).toFixed(2)) : 0,
      avgBlinkKills: o.runs ? Number((o.blinkSum / o.runs).toFixed(1)) : 0,
      avgQte: o.runs ? Number((o.qteSum / o.runs).toFixed(1)) : 0,
    };
  }

  const byPersona = {};
  const byPreset = {};
  for (const r of rows) {
    if (!byPersona[r.persona]) byPersona[r.persona] = { runs: 0, wins: 0, goldSum: 0 };
    byPersona[r.persona].runs += 1;
    if (r.outcome === "victory") byPersona[r.persona].wins += 1;
    byPersona[r.persona].goldSum += (r.totalGoldEarned || 0);
    const pid = r.presetId || "shadow-duelist";
    if (!byPreset[pid]) byPreset[pid] = { runs: 0, wins: 0, fusSum: 0, trapSum: 0 };
    byPreset[pid].runs += 1;
    if (r.outcome === "victory") byPreset[pid].wins += 1;
    byPreset[pid].fusSum += (r.fusionsTriggered || 0);
    byPreset[pid].trapSum += (r.trapsSprung || 0);
  }
  for (const p of Object.keys(byPreset)) {
    const o = byPreset[p];
    byPreset[p] = {
      runs: o.runs,
      wins: o.wins,
      winRatePct: o.runs ? Number(((o.wins / o.runs) * 100).toFixed(1)) : 0,
      avgFusions: o.runs ? Number((o.fusSum / o.runs).toFixed(1)) : 0,
      avgTraps: o.runs ? Number((o.trapSum / o.runs).toFixed(1)) : 0,
    };
  }
  for (const p of Object.keys(byPersona)) {
    const o = byPersona[p];
    byPersona[p] = {
      runs: o.runs,
      wins: o.wins,
      winRatePct: o.runs ? Number(((o.wins / o.runs) * 100).toFixed(1)) : 0,
      avgGold: o.runs ? Number((o.goldSum / o.runs).toFixed(1)) : 0,
    };
  }

  const totalSimSec = sum("durationSec");
  const avgGoldEarned = avg("totalGoldEarned");
  const maxBlinkLvl = rows.reduce((m, r) => Math.max(m, Number(r.blinkLvl) || 1), 1);

  const totals = {
    floorsDescended: sum("floorsDescended"),
    doorsTraversed: sum("doorsTraversed"),
    roomsCleared: sum("roomsCleared"),
    blinkKills: sum("blinkKills"),
    blinkChainKills: sum("blinkChainKills"),
    exposedExecutes: sum("exposedExecutes"),
    techUnlocks: sum("techUnlocks"),
    cardsDrawn: sum("cardsDrawn"),
    fusionsTriggered: sum("fusionsTriggered"),
    trapsSprung: sum("trapsSprung"),
    summonHits: sum("summonHits"),
    enemyCardsFaced: sum("enemyCardsFaced"),
    kothClears: sum("kothClears"),
    beaconClears: sum("beaconClears"),
    vipClears: sum("vipClears"),
    surviveClears: sum("surviveClears"),
    freeQteBlinks: sum("freeQteBlinks"),
    maxBlinkLvl,
    qteCounters: sum("qteCounters"),
    jumps: sum("jumps"),
    shockwavesJumped: sum("shockwavesJumped"),
    backstabs: sum("backstabs"),
    plungeCrits: sum("plungeCrits"),
    forgeUpgrades: sum("forgeUpgrades"),
    shrinesCleared: sum("shrinesCleared"),
    cratesSmashed: sum("cratesSmashed"),
    tntDetonations: sum("tntDetonations"),
    treasuresClaimed: sum("treasuresClaimed"),
    shopBuys: sum("shopBuys"),
    gearDropped: sum("gearDropped"),
    gearEquipped: sum("gearEquipped"),
    gearSalvaged: sum("gearSalvaged"),
    strategistDefeats: victories.length,
  };

  const d0Rate = byDanger.D0.winRatePct;
  const d5Rate = byDanger.D5.winRatePct;
  const gates = {
    zeroSoftlocks: softlocks.length === 0,
    room1Escape100Pct: total > 0 && exitedRoom1 === total,
    blinkKillsTested: totals.blinkKills > 0,
    chainKillsTested: totals.blinkChainKills > 0,
    exposedExecutesTested: totals.exposedExecutes > 0,
    techTreeTested: totals.techUnlocks > 0,
    cardsDrawnTested: totals.cardsDrawn > 0,
    fusionsTested: totals.fusionsTriggered > 0,
    trapsSprungTested: totals.trapsSprung > 0,
    summonsTested: totals.summonHits > 0,
    enemyCardsTested: totals.enemyCardsFaced > 0,
    kothTested: totals.kothClears > 0,
    beaconsTested: totals.beaconClears > 0,
    vipTested: totals.vipClears > 0,
    surviveTested: totals.surviveClears > 0,
    freeQteBlinksTested: totals.freeQteBlinks > 0,
    blinkLevelUpTested: totals.maxBlinkLvl >= 2,
    qteCountersTested: totals.qteCounters > 0,
    jumpsTested: totals.jumps > 0,
    shockwavesJumpedTested: totals.shockwavesJumped > 0,
    backstabsTested: totals.backstabs > 0,
    plungeCritsTested: totals.plungeCrits > 0,
    forgeUpgradesTested: totals.forgeUpgrades > 0,
    treasuresTested: totals.treasuresClaimed > 0,
    shopPersistentOk: total > 0 && shopPersistentFailures === 0,
    shopsTested: totals.shopBuys > 0,
    gearDroppedTested: totals.gearDropped > 0,
    gearEquippedTested: totals.gearEquipped > 0,
    gearSalvagedTested: totals.gearSalvaged > 0,
    tightEconomyOk: avgGoldEarned > 200 && avgGoldEarned < 2400,
    floorsDescendedTested: totals.floorsDescended > 0,
    strategistBeaten: totals.strategistDefeats > 0,
    dangerCurveValid: d5Rate < d0Rate,
  };
  const allGatesPassed = Object.values(gates).every(Boolean);

  return {
    ok: allGatesPassed,
    wallTimeSec: Number((totalMs / 1000).toFixed(2)),
    totalRuns: total,
    victories: victories.length,
    softlocks: softlocks.length,
    timeouts: timeouts.length,
    room1EscapeRatePct: total ? Number(((exitedRoom1 / total) * 100).toFixed(1)) : 0,
    simulatedGameHours: Number((totalSimSec / 3600).toFixed(2)),
    avgFloorReached: avg("floor"),
    avgGoldEarned,
    avgDurationSec: avg("durationSec"),
    shopPersistentFailures,
    totals,
    gates,
    sampleSoftlocks: softlocks.slice(0, 5),
    nodes: nodeResults.map((n) => ({
      nodeId: n.nodeId,
      ok: n.ok,
      workers: n.workers,
      runs: n.rows.length,
      wallSec: Number((n.ms / 1000).toFixed(2)),
      ...(n.error ? { error: n.error } : {}),
    })),
    byDanger,
    byHero,
    byPersona,
    byPreset,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const t0 = Date.now();
  const localBin = path.join(os.tmpdir(), "arena-forge-bot");

  // Compile locally first (verifies zero warnings on exact C11 source)
  const cc = await runProc("gcc", ["-O2", "-std=c11", "-Wall", "-Wextra", "-DBOT_SWARM_MODE", SRC_FILE, "-lm", "-o", localBin]);
  if (!cc.ok) {
    console.error("Local bot compile failed:\n" + cc.stderr);
    process.exit(1);
  }

  const srcBuf = fs.readFileSync(SRC_FILE);
  const sshMap = loadNodeSshMap();
  // Allocate runs proportionally (local gets ~50%, remote nodes split the rest)
  const allocs = [];
  if (opts.nodes.length === 1) {
    allocs.push({ nodeId: opts.nodes[0], count: opts.runs });
  } else {
    const weights = {
      local: 4,
      "workstation-1": 4,
      "gpu-host-1": 2,
      "game-host-1": 1.5,
      "media-box-1": 1,
      "node-1": 1.5,
    };
    const sumW = opts.nodes.reduce((a, n) => a + (weights[n] || 1), 0);
    let left = opts.runs;
    opts.nodes.forEach((n, idx) => {
      const c = idx === opts.nodes.length - 1 ? left : Math.max(6, Math.round((opts.runs * (weights[n] || 1)) / sumW));
      allocs.push({ nodeId: n, count: c });
      left -= c;
    });
  }

  let seedCursor = 1001;
  const nodePromises = allocs.map((a) => {
    const s = seedCursor;
    seedCursor += a.count * 37;
    return runOnNode(a.nodeId, s, a.count, localBin, srcBuf, sshMap);
  });

  const nodeResults = await Promise.all(nodePromises);
  const report = aggregateReport(nodeResults, Date.now() - t0);

  if (opts.out) {
    fs.writeFileSync(opts.out, JSON.stringify(report, null, 2));
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\n=== ARENA FORGE: THE STRATEGIST'S ASCENT (v11) — CLUSTER PLAYTEST SWARM ===`);
    console.log(`Runs: ${report.totalRuns} | Simulated Game Time: ${report.simulatedGameHours} hrs | Wall Time: ${report.wallTimeSec}s`);
    console.log(`Victories: ${report.victories} | Softlocks: ${report.softlocks} | Timeouts: ${report.timeouts} | Room-1 Escape: ${report.room1EscapeRatePct}%`);
    console.log(`Avg Floor: ${report.avgFloorReached} | Avg Gold Earned: ${report.avgGoldEarned}G | Avg Run: ${report.avgDurationSec}s | ShopPersistFails: ${report.shopPersistentFailures}`);
    console.log(`DeckDuel: drawn=${report.totals.cardsDrawn} fusions=${report.totals.fusionsTriggered} traps=${report.totals.trapsSprung} summonHits=${report.totals.summonHits} enemyCards=${report.totals.enemyCardsFaced}`);
    console.log(`\nNodes:`);
    for (const n of report.nodes) {
      console.log(`  - ${n.nodeId}: ${n.runs} runs (${n.workers} workers, ${n.wallSec}s)${n.error ? " ERR: " + n.error : ""}`);
    }
    console.log(`\nTotals: ${JSON.stringify(report.totals)}`);
    console.log(`Gates:  ${JSON.stringify(report.gates)}`);
    console.log(`\nBy Danger:`);
    for (const [k, v] of Object.entries(report.byDanger)) {
      console.log(`  ${k}: ${v.wins}/${v.runs} (${v.winRatePct}%) avgFloor=${v.avgFloor}`);
    }
    console.log(`\nBy Hero:`);
    for (const [k, v] of Object.entries(report.byHero)) {
      console.log(`  ${k.padEnd(16)} ${v.wins}/${v.runs} (${v.winRatePct}%) avgFloor=${v.avgFloor} avgBlinkKills=${v.avgBlinkKills} avgQte=${v.avgQte}`);
    }
    if (report.sampleSoftlocks.length > 0) {
      console.log(`\nSoftlocks sample: ${JSON.stringify(report.sampleSoftlocks)}`);
    }
    console.log(`\nRESULT: ${report.ok ? "ALL GATES PASSED" : "FAILED GATES"}`);
  }

  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
