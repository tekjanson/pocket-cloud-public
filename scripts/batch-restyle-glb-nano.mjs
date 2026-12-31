#!/usr/bin/env node
/**
 * Resumable Batch GLB -> Blink the End / Nano Banana Painterly Cel Restyler.
 * Scans ~/.cluster/data/cel-sheets/ for all glb-* and prop-* packs still on
 * glb-toon-bake / glb-prop-bake (or restyleVersion < 1) and runs restyleGlbPackToNano.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { restyleGlbPackToNano } from "../shared/cel-sheet/restyle-glb-nano.mjs";

const CEL_ROOT = path.join(os.homedir(), ".cluster", "data", "cel-sheets");

function parseArgs(argv) {
  const out = { concurrency: 3, delayMs: 500, force: false, onlyCreatures: false, limit: 0, minVersion: 1, ids: null };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--force") out.force = true;
    else if (a === "--creatures-only") out.onlyCreatures = true;
    else if (a === "--concurrency" && argv[i + 1]) { out.concurrency = Math.max(1, Math.min(8, Number(argv[++i]) || 3)); }
    else if (a === "--delay-ms" && argv[i + 1]) { out.delayMs = Math.max(0, Number(argv[++i]) || 0); }
    else if (a === "--limit" && argv[i + 1]) { out.limit = Math.max(0, Number(argv[++i]) || 0); }
    else if (a === "--min-version" && argv[i + 1]) { out.minVersion = Math.max(1, Number(argv[++i]) || 1); }
    else if (a === "--ids" && argv[i + 1]) { out.ids = new Set(String(argv[++i]).split(",").map((s) => s.trim()).filter(Boolean)); }
  }
  return out;
}

function collectPending(opts) {
  const entries = fs.readdirSync(CEL_ROOT).sort();
  const list = [];
  for (const id of entries) {
    if (!id.startsWith("glb-") && !id.startsWith("prop-")) continue;
    const mp = path.join(CEL_ROOT, id, `${id}-cel12.json`);
    if (!fs.existsSync(mp)) continue;
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(mp, "utf8")); } catch { continue; }
    if (opts.ids && !opts.ids.has(id)) continue;
    const st = String(meta.sourceType || "");
    const isGlbCreature = st === "glb-toon-bake" || st === "glb-nano-restyle";
    const isGlbProp = st === "glb-prop-bake" || st === "glb-prop-nano";
    if (!isGlbCreature && !isGlbProp) continue;
    if (opts.onlyCreatures && isGlbProp) continue;
    if (!opts.force && Number(meta.restyleVersion || 0) >= opts.minVersion && /^glb-(prop-)?nano/.test(st)) continue;
    list.push({ id, isProp: isGlbProp, frames: meta.frameCount || 0 });
  }
  // Creatures first, then props
  list.sort((a, b) => (a.isProp === b.isProp ? a.id.localeCompare(b.id) : (a.isProp ? 1 : -1)));
  return opts.limit > 0 ? list.slice(0, opts.limit) : list;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function main() {
  const opts = parseArgs(process.argv);
  const queue = collectPending(opts);
  console.log(`=== Batch Restyling ${queue.length} GLB Pack(s) -> Blink-Nano (concurrency=${opts.concurrency}, force=${opts.force}) ===`);
  if (!queue.length) {
    console.log("Nothing pending — all GLB packs are already restyled!");
    return;
  }
  let idx = 0;
  const results = [];
  async function worker() {
    while (idx < queue.length) {
      const i = idx++;
      const item = queue[i];
      const t0 = Date.now();
      try {
        const res = await restyleGlbPackToNano({ packId: item.id, force: opts.force });
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        results.push({ id: item.id, ok: true, ...res, sec });
        console.log(`[${i + 1}/${queue.length}] ${item.id} (${item.isProp ? "prop" : "creature"}) -> ${res.status} ${res.clips || 0}c/${res.frames || 0}f meanIoU=${res.meanIoU || 0} (${sec}s)`);
      } catch (err) {
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const msg = String(err && err.message ? err.message : err);
        results.push({ id: item.id, ok: false, error: msg, sec });
        console.error(`[${i + 1}/${queue.length}] ${item.id} -> FAIL (${sec}s): ${msg}`);
      }
      if (opts.delayMs > 0) await sleep(opts.delayMs);
    }
  }
  await Promise.all(Array.from({ length: opts.concurrency }, () => worker()));
  const ok = results.filter((r) => r.ok).length;
  const fail = results.filter((r) => !r.ok);
  console.log(`=== DONE: ok=${ok}, failed=${fail.length} ===`);
  if (fail.length) console.log("FAILED:", JSON.stringify(fail, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
