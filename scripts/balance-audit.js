#!/usr/bin/env node
"use strict";

const { evaluateBalance } = require("../apps/blink-breaker/lib/balance-model");

const report = evaluateBalance();

console.log("\n=== BLINK BREAKER BALANCE AUDIT ===");
console.log(`SCORE: ${report.balanceScore} / 100  [${report.verdict}]  (Failed checks: ${report.failedCount}/${report.checks.length})\n`);

console.log("Checks:");
for (const c of report.checks) {
  const icon = c.ok ? "✓" : "✗";
  console.log(`  ${icon} ${c.label.padEnd(40)} val=${String(c.value).padEnd(28)} target=${c.target}`);
}

console.log("\nFloor 1 -> 10 Progression Table:");
console.log("  Fl | Build         | SwarmHP | DMG | ExecDMG | SwTTK | BrTTK | HTD");
for (const r of report.floorTable) {
  console.log(
    `  F${String(r.floor).padEnd(2)}| ${r.build.padEnd(13)} | ${String(r.swarmerHp).padEnd(7)} | ${String(r.swarmerDmg).padEnd(3)} | ${String(r.execDmg).padEnd(7)} | ${String(r.swarmerExecTtk).padEnd(5)} | ${String(r.bruteExecTtk).padEnd(5)} | ${r.hitsToDieSwarmer}`
  );
}

console.log("\nHero Parity (Floor 1):");
for (const h of report.heroParity) {
  console.log(`  ${h.name.padEnd(16)} HP=${h.hp} ARM=${h.armor} GunDPS=${String(h.gunDps).padEnd(5)} EHP=${String(h.ehp).padEnd(6)} Comp=${h.composite} (dev ${h.devPct}%)`);
}

if (report.cardEconomy) {
  const ce = report.cardEconomy;
  console.log("\nCard-Economy Pacing:");
  console.log(`  Grit curve (9 cards): [${ce.gritByDeckSize.join(", ")}] = ${ce.totalGritForFullDeck} meaningful losses`);
  console.log(`  Suicide loss (0 rooms/kills): ${ce.suicideDrafts} draft, ${ce.suicideGrit} grit`);
  console.log(`  1 meaningful loss (0 bosses): ${ce.oneLossDrafts} draft, ${ce.oneLossGrit} grit`);
  console.log(`  Boss kills: 1 boss -> ${ce.boss1Drafts} draft | 3 bosses -> ${ce.boss3Drafts} drafts (cap ${ce.maxDraftsPerRun}/run, min ${ce.minBossRunsForFullDeck} runs)`);
}

if (report.failedExecPunish) {
  const fp = report.failedExecPunish;
  console.log("\nFailed-Execution Punishment vs Phantom Bounce Perk:");
  console.log(`  Baseline miss: stumble=${fp.baseStumble}s chargeSpent=${fp.baseChargeSpent} invuln=${fp.baseInvuln}s foeStun=${fp.baseBruteStun}s flowDropped=${fp.baseFlowDropped}`);
  console.log(`  Phantom Bounce perk: stumble=${fp.perkStumble}s foeStun=${fp.perkBruteStun}s`);
}

if (report.aerial) {
  const ae = report.aerial;
  console.log("\nAerial Combat & Jump Crystal Parity:");
  console.log(`  Dash-only immunity: ${ae.immunityOk} | F1 Clash TTK Sky=${ae.f1SkyClashTtk} Hawk=${ae.f1HawkClashTtk} | F10 Starter=${ae.f10StarterSkyTtk} Synergy=${ae.f10SynergySkyTtk}`);
  console.log(`  Ground Camper: HP=${ae.camper.hpPct}% diveBombs=${ae.camper.diveBombs} | Air Crystal-Chainer: HP=${ae.aerialPlayer.hpPct}% clashes=${ae.aerialPlayer.clashes} cleared=${ae.aerialPlayer.cleared}`);
  console.log(`  Jump Crystals: min=${ae.minCrystalCount}/room, worst quadrant dist=${ae.worstQuadDist}px`);
}

if (report.procLayouts) {
  const pl = report.procLayouts;
  console.log("\nProcedural 3D Platforming Variety:");
  console.log(`  Unique layouts: ${pl.uniqueCount}/${pl.totalSampled} | Start differs: ${pl.startDiffers} | Archetypes (${pl.archetypeCount}): [${pl.archetypes.join(", ")}]`);
  console.log(`  Clearance: overlaps=${pl.overlaps} doorBlocks=${pl.doorBlocks} badSummits=${pl.badSummits}`);
}

if (report.simulations) {
  const f1 = report.simulations.floor1Starter;
  const f1r = report.simulations.floor1Reckless;
  const f8 = report.simulations.floor8Comparison;
  console.log("\nHeadless Real-Engine Combat Simulations:");
  console.log(`  F1 Skilled  (${f1.runs} rooms): ${f1.cleared}/${f1.runs} cleared (${f1.clearRatePct}%), avg end HP=${f1.avgEndHpPct}%, NaN=${f1.anyNan}`);
  if (f1r) {
    console.log(`  F1 Reckless (${f1r.runs} rooms): ${f1r.cleared}/${f1r.runs} cleared (${f1r.clearRatePct}%), avg end HP=${f1r.avgEndHpPct}%`);
  }
  console.log(`  F8 Starter vs Synergy (${f8.runs} rooms): Starter ${f8.starterClearRatePct}% (${f8.starterAvgTimeSec}s) vs Synergy ${f8.synergyClearRatePct}% (${f8.synergyAvgTimeSec}s) -> ${f8.speedupRatio}x faster`);
}

if (report.recommendations.length > 0) {
  console.log("\nAuto-Tune Recommendations:");
  for (const rec of report.recommendations) {
    console.log(`  - [${rec.id}] ${rec.message}`);
  }
}

console.log(`\nBALANCE RESULT: ${report.pass ? "PASS" : "FAIL"}\n`);
process.exit(report.pass ? 0 : 1);
