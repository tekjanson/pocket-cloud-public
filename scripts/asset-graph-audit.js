#!/usr/bin/env node
"use strict";

/**
 * Deterministic Pocket Cloud Game Studio Asset Provenance & Uniqueness Audit Gate.
 * Loads apps/game-studio/studio-roster.json and verifies every studio game's assets:
 *   1. 100% disk <-> assets-manifest.json coverage (0 untracked, 0 missing)
 *   2. Zero stock / unverified origins (all assets carry approved origin + prompt + history[])
 *   3. Zero SHA-256 duplicates AND zero image pHash near-duplicates (Hamming <= 1 fails)
 *   4. Valid .glb binary glTF 2.0 header, normals, UVs, and poly budget (4..4500 tris)
 *   5. Zero orphan assets (usedBy.length >= 1)
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..");
const ROSTER_PATH = path.join(REPO_ROOT, "apps/game-studio/studio-roster.json");

const APPROVED_ORIGINS = new Set([
  "nano-banana",
  "custom-ps1-mesh-builder",
  "gpu-3d-gen",
  "colab-gpu-triposr",
  "custom-script-authored",
]);

function walkFiles(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full, base));
    else if (ent.isFile()) out.push("assets/" + path.relative(base, full).replace(/\\/g, "/"));
  }
  return out.sort();
}

function hammingHex64(a, b) {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 64;
  let x = BigInt("0x" + a) ^ BigInt("0x" + b);
  let c = 0;
  while (x > 0n) {
    c += Number(x & 1n);
    x >>= 1n;
  }
  return c;
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function auditGame(game) {
  const appDir = path.join(REPO_ROOT, "apps", game.id);
  const assetsDir = path.join(appDir, "public/assets");
  const manifestPath = path.join(REPO_ROOT, game.assetManifestRel || `apps/${game.id}/assets-manifest.json`);
  const failures = [];
  const warnings = [];
  if (!fs.existsSync(manifestPath)) {
    return { gameId: game.id, ok: false, failures: [`Missing ${path.relative(REPO_ROOT, manifestPath)}`], warnings };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const diskFiles = walkFiles(assetsDir);
  const manifestAssets = Array.isArray(manifest.assets) ? manifest.assets : [];
  const manifestPaths = manifestAssets.map((a) => a.path);
  const diskSet = new Set(diskFiles);
  const manifestSet = new Set(manifestPaths);

  const untracked = diskFiles.filter((f) => !manifestSet.has(f));
  const missing = manifestPaths.filter((f) => !diskSet.has(f));
  if (untracked.length) failures.push(`Untracked files on disk: ${untracked.join(", ")}`);
  if (missing.length) failures.push(`Manifest entries missing on disk: ${missing.join(", ")}`);

  const shaMap = new Map();
  const phashList = [];
  let meshCount = 0;
  let validOriginCount = 0;
  let orphans = 0;

  for (const a of manifestAssets) {
    const abs = path.join(appDir, "public", a.path);
    if (!fs.existsSync(abs)) continue;
    const realSha = sha256File(abs);
    if (realSha !== a.sha256) failures.push(`SHA-256 mismatch: ${a.path}`);
    if (shaMap.has(realSha)) failures.push(`Duplicate SHA-256: ${a.path} == ${shaMap.get(realSha)}`);
    else shaMap.set(realSha, a.path);

    if (!APPROVED_ORIGINS.has(a.origin)) failures.push(`Unapproved origin '${a.origin}' on ${a.path}`);
    else validOriginCount += 1;

    if (!a.prompt || String(a.prompt).trim().length < 10) failures.push(`Missing/short provenance prompt on ${a.path}`);
    if (!Array.isArray(a.history) || a.history.length < 1) failures.push(`Missing provenance history[] on ${a.path}`);
    if (!Array.isArray(a.usedBy) || a.usedBy.length < 1) {
      orphans += 1;
      failures.push(`Orphan asset (unused): ${a.path}`);
    }

    if (a.kind === "mesh_glb") {
      meshCount += 1;
      const buf = fs.readFileSync(abs);
      if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67 || buf.readUInt32LE(4) !== 2) {
        failures.push(`Invalid glTF 2.0 header on ${a.path}`);
      }
      if (!a.hasNormals || !a.hasUVs) failures.push(`Mesh missing normals/UVs: ${a.path}`);
      if ((a.polyCount || 0) > 4500 || (a.polyCount || 0) < 4) {
        failures.push(`Mesh polyCount out of budget (4..4500): ${a.path} (${a.polyCount})`);
      }
    } else if (a.pHash) {
      for (const prev of phashList) {
        const dist = hammingHex64(a.pHash, prev.pHash);
        if (dist <= 4) {
          warnings.push(`Visual similarity (pHash dist=${dist}): ${a.path} ~ ${prev.path}`);
          if (dist <= 1) failures.push(`Near-identical image duplicate (dist=${dist}): ${a.path} ~ ${prev.path}`);
        }
      }
      phashList.push({ path: a.path, pHash: a.pHash });
    }
  }

  return {
    gameId: game.id,
    title: game.title,
    dimension: game.dimension,
    ok: failures.length === 0,
    diskCount: diskFiles.length,
    manifestCount: manifestAssets.length,
    meshCount,
    validOriginCount,
    orphans,
    uniqueShaCount: shaMap.size,
    failures,
    warnings,
  };
}

function runAssetGraphAudit({ gameId = null } = {}) {
  if (!fs.existsSync(ROSTER_PATH)) {
    return { ok: false, failures: ["Missing apps/game-studio/studio-roster.json"], games: [] };
  }
  const roster = JSON.parse(fs.readFileSync(ROSTER_PATH, "utf8"));
  const selected = (roster.games || []).filter((g) => !gameId || g.id === gameId);
  if (gameId && selected.length === 0) {
    return { ok: false, failures: [`Unknown studio game '${gameId}'`], games: [] };
  }
  const games = selected.map(auditGame);
  const totalAssets = games.reduce((sum, g) => sum + (g.manifestCount || 0), 0);
  const ok = games.every((g) => g.ok);
  return {
    ok,
    studioName: roster.studioName,
    checkedAt: new Date().toISOString(),
    gameCount: games.length,
    totalAssets,
    games,
  };
}

if (require.main === module) {
  const idx = process.argv.indexOf("--game");
  const gameId = idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
  const report = runAssetGraphAudit({ gameId });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

module.exports = { runAssetGraphAudit };
