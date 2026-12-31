#!/usr/bin/env node
/**
 * Resumable $0 CC0 GLB Creature & Biome Prop Batch Baker.
 * Downloads uncompressed Quaternius CC0 .glb models from quaternius-showcase
 * and compiles HD 512px toon-cel multi-clip sprite atlases into ~/.cluster/data/cel-sheets/.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const BAKER_JS = path.join(REPO_ROOT, "shared", "cel-sheet", "bake-glb-cel.mjs");
const RAW_BASE = "https://raw.githubusercontent.com/trebeljahr/quaternius-showcase/main/public/glb";
const SRC_ROOT = path.join(os.homedir(), ".cluster", "data", "animation-sources", "cc0");
const CEL_ROOT = path.join(os.homedir(), ".cluster", "data", "cel-sheets");

const ROSTER = [
  // animals_pack (6 new)
  { id: "glb-alpaca", label: "Alpaca", pack: "animals_pack", file: "Alpaca.glb", family: "quadruped" },
  { id: "glb-cow", label: "Cow", pack: "animals_pack", file: "Cow.glb", family: "quadruped" },
  { id: "glb-deer", label: "Deer", pack: "animals_pack", file: "Deer.glb", family: "quadruped" },
  { id: "glb-donkey", label: "Donkey", pack: "animals_pack", file: "Donkey.glb", family: "quadruped" },
  { id: "glb-husky", label: "Husky", pack: "animals_pack", file: "Husky.glb", family: "quadruped" },
  { id: "glb-shiba", label: "Shiba Inu", pack: "animals_pack", file: "ShibaInu.glb", family: "quadruped" },
  // dinosaurs_pack (4 new)
  { id: "glb-triceratops", label: "Triceratops", pack: "dinosaurs_pack", file: "Triceratops.glb", family: "quadruped" },
  { id: "glb-stegosaurus", label: "Stegosaurus", pack: "dinosaurs_pack", file: "Stegosaurus.glb", family: "quadruped" },
  { id: "glb-apatosaurus", label: "Apatosaurus", pack: "dinosaurs_pack", file: "Apatosaurus.glb", family: "quadruped" },
  { id: "glb-parasaurolophus", label: "Parasaurolophus", pack: "dinosaurs_pack", file: "Parasaurolophus.glb", family: "biped" },
  // easy_enemies_pack & platformer_game_pack (8 new)
  { id: "glb-spider", label: "Giant Spider", pack: "easy_enemies_pack", file: "Spider.glb", family: "arachnid" },
  { id: "glb-snake", label: "Viper Snake", pack: "easy_enemies_pack", file: "Snake.glb", family: "serpentine" },
  { id: "glb-cobra", label: "King Cobra", pack: "easy_enemies_pack", file: "Snake_angry.glb", family: "serpentine" },
  { id: "glb-frog", label: "Tree Frog", pack: "easy_enemies_pack", file: "Frog.glb", family: "hopper" },
  { id: "glb-rat", label: "Sewer Rat", pack: "easy_enemies_pack", file: "Rat.glb", family: "quadruped" },
  { id: "glb-wasp", label: "Hornet Wasp", pack: "easy_enemies_pack", file: "Wasp.glb", family: "insect" },
  { id: "glb-bee", label: "Bumble Bee", pack: "platformer_game_pack", file: "Bee.glb", family: "insect" },
  { id: "glb-crab", label: "Battle Crab", pack: "platformer_game_pack", file: "Crab.glb", family: "crustacean" },
  // fish_pack & cute_fish_pack (11 new)
  { id: "glb-great-shark", label: "Great White Shark", pack: "fish_pack", file: "Shark.glb", family: "aquatic" },
  { id: "glb-whale", label: "Humpback Whale", pack: "fish_pack", file: "Whale.glb", family: "aquatic" },
  { id: "glb-dolphin", label: "Dolphin", pack: "fish_pack", file: "Dolphin.glb", family: "aquatic" },
  { id: "glb-manta-ray", label: "Manta Ray", pack: "fish_pack", file: "Manta_ray.glb", family: "aquatic" },
  { id: "glb-goblin-shark", label: "Goblin Shark", pack: "cute_fish_pack", file: "GoblinShark.glb", family: "aquatic" },
  { id: "glb-piranha", label: "Piranha", pack: "cute_fish_pack", file: "Piranha.glb", family: "aquatic" },
  { id: "glb-pufferfish", label: "Pufferfish", pack: "cute_fish_pack", file: "Puffer.glb", family: "aquatic" },
  { id: "glb-clownfish", label: "Clownfish", pack: "cute_fish_pack", file: "Clownfish.glb", family: "aquatic" },
  { id: "glb-swordfish", label: "Swordfish", pack: "cute_fish_pack", file: "Swordfish.glb", family: "aquatic" },
  { id: "glb-lionfish", label: "Lionfish", pack: "cute_fish_pack", file: "BlackLionFish.glb", family: "aquatic" },
  { id: "glb-blobfish", label: "Blobfish", pack: "cute_fish_pack", file: "Blobfish.glb", family: "aquatic" },
  // mech_pack, cyberpunk_pack, single_knight_pack, modular_men, modular_women (9 new)
  { id: "glb-leela-mech", label: "Leela Mech", pack: "mech_pack", file: "Leela.glb", family: "mech" },
  { id: "glb-mike-mech", label: "Mike Mech", pack: "mech_pack", file: "Mike.glb", family: "mech" },
  { id: "glb-stan-mech", label: "Stan Mech", pack: "mech_pack", file: "Stan.glb", family: "mech" },
  { id: "glb-cyber-drone", label: "Cyber Gun Drone", pack: "cyberpunk_pack", file: "Enemy_Flying_Gun.glb", family: "mech" },
  { id: "glb-cyber-walker", label: "Cyber Walker Mech", pack: "cyberpunk_pack", file: "Enemy_2Legs_Gun.glb", family: "mech" },
  { id: "glb-knight", label: "Iron Knight", pack: "single_knight_pack", file: "KnightCharacter.glb", family: "biped" },
  { id: "glb-witch", label: "Shadow Witch", pack: "modular_women", file: "Witch.glb", family: "biped" },
  { id: "glb-king", label: "Crown King", pack: "modular_men", file: "King.glb", family: "biped" },
  { id: "glb-swat", label: "SWAT Operative", pack: "modular_men", file: "Swat.glb", family: "biped" },
  // Coastal Reef Biome Props (2 new -> closes biomeGapCount to 0!)
  { id: "prop-reef-boat", label: "Coastal Reef Boat", pack: "cute_fish_pack", file: "Boat.glb", family: "prop", prop: true, biome: "coastal-reef-ocean" },
  { id: "prop-reef-dock", label: "Coastal Reef Dock", pack: "cute_fish_pack", file: "Dock_Long.glb", family: "prop", prop: true, biome: "coastal-reef-ocean" },
];

async function downloadIfMissing(url, destPath) {
  if (fs.existsSync(destPath) && fs.statSync(destPath).size > 1000) return false;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
  return true;
}

function runBaker(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BAKER_JS, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

async function processEntry(entry) {
  const outDir = path.join(CEL_ROOT, entry.id);
  const metaJson = path.join(outDir, `${entry.id}-cel12.json`);
  if (fs.existsSync(metaJson)) {
    return { id: entry.id, status: "skipped-exists" };
  }
  const url = `${RAW_BASE}/${entry.pack}/${entry.file}`;
  const localDir = entry.prop ? path.join(SRC_ROOT, "biomes", "glb") : path.join(SRC_ROOT, "glb");
  const localName = entry.pack === "fish_pack" && entry.file === "Shark.glb" ? "FishPack_Shark.glb" : entry.file;
  const glbPath = path.join(localDir, localName);
  try {
    await downloadIfMissing(url, glbPath);
    const args = [
      "--id", entry.id,
      "--glb", glbPath,
      "--out", outDir,
      "--hd",
      "--pad", "1.48",
      "--family", entry.family,
      "--label", entry.label,
      "--license", "CC0",
      "--source-url", url,
    ];
    if (entry.prop) {
      args.push("--prop", "--biome", entry.biome);
    }
    const r = await runBaker(args);
    if (r.code !== 0) {
      return { id: entry.id, status: "fail", error: r.err.trim().split("\n").slice(-3).join(" | ") };
    }
    let parsed = {};
    try { parsed = JSON.parse(r.out); } catch {}
    return { id: entry.id, status: "ok", frames: parsed.frameCount || 0, clips: Object.keys(parsed.clips || {}).length };
  } catch (e) {
    return { id: entry.id, status: "fail", error: String(e.message || e) };
  }
}

async function main() {
  const concurrency = Math.max(1, Math.min(4, Number(process.env.BAKE_CONCURRENCY) || 3));
  console.log(`=== Batch Baking ${ROSTER.length} CC0 GLB Packs (concurrency=${concurrency}) ===`);
  let idx = 0;
  const results = [];
  async function worker() {
    while (idx < ROSTER.length) {
      const i = idx++;
      const entry = ROSTER[i];
      const res = await processEntry(entry);
      results.push(res);
      const tag = res.status === "ok" ? `OK (${res.frames}f, ${res.clips} clips)` : (res.status === "skipped-exists" ? "SKIP (exists)" : `FAIL: ${res.error}`);
      console.log(`[${i + 1}/${ROSTER.length}] ${entry.id} (${entry.family}) -> ${tag}`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const okCount = results.filter((r) => r.status === "ok").length;
  const skipCount = results.filter((r) => r.status === "skipped-exists").length;
  const failList = results.filter((r) => r.status === "fail");
  console.log(`=== DONE: ok=${okCount}, skipped=${skipCount}, failed=${failList.length} ===`);
  if (failList.length) {
    console.log("FAILED:", JSON.stringify(failList, null, 2));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
