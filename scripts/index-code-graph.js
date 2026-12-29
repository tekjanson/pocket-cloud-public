#!/usr/bin/env node
"use strict";

const { execFileSync } = require("child_process");
const path = require("path");
const { createLocalAiClient } = require("../shared/app-kit/local-ai");
const kg = require("../shared/knowledge-graph");

function detectGitHead(rootDir) {
  try {
    return execFileSync("git", ["-C", rootDir, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function buildCodeEmbeddingText(f) {
  const syms = Array.isArray(f.symbols) && f.symbols.length ? ` | symbols: ${f.symbols.slice(0, 20).join(", ")}` : "";
  return `${f.filePath} | owner:${f.ownerNodeId} | lang:${f.lang} | ${f.summary || ""}${syms}`.slice(0, 1200);
}

async function embedIndexedCode(codeStore, { model = "nomic-embed-text", force = false, limit = 2000, concurrency = 6 } = {}) {
  const localAi = createLocalAiClient();
  const pending = codeStore.listFilesNeedingEmbeddings(model, { force, limit });
  const t0 = Date.now();
  if (pending.length === 0) {
    return {
      ok: true,
      model,
      embedded: 0,
      failed: 0,
      pending: 0,
      elapsedMs: 0,
      embeddingStats: codeStore.getEmbeddingStats(),
    };
  }

  let cursor = 0;
  let embedded = 0;
  let failed = 0;
  const batch = [];
  const workers = Math.min(Math.max(1, concurrency), pending.length);

  async function worker() {
    while (cursor < pending.length) {
      const idx = cursor++;
      const item = pending[idx];
      const text = buildCodeEmbeddingText(item);
      try {
        const res = await localAi.embed(text, { model, timeoutMs: 8000 });
        if (res && res.ok && Array.isArray(res.vector) && res.vector.length > 0) {
          batch.push({
            filePath: item.filePath,
            model: res.model || model,
            contentHash: item.contentHash,
            vector: res.vector,
          });
          embedded += 1;
        } else {
          failed += 1;
        }
      } catch {
        failed += 1;
      }
      if (batch.length >= 64) {
        const flush = batch.splice(0, batch.length);
        codeStore.upsertEmbeddingsBatch(flush);
      }
    }
  }

  await Promise.all(Array.from({ length: workers }, () => worker()));
  if (batch.length > 0) {
    codeStore.upsertEmbeddingsBatch(batch);
  }

  return {
    ok: embedded > 0 || failed === 0,
    model,
    pending: pending.length,
    embedded,
    failed,
    elapsedMs: Date.now() - t0,
    embeddingStats: codeStore.getEmbeddingStats(),
  };
}

async function main() {
  const args = process.argv.slice(2);
  let rootDir = path.resolve(__dirname, "..");
  let dbPath = null;
  let noExtraRepos = false;
  let doEmbed = false;
  let embedOnly = false;
  let force = false;
  let embedModel = "nomic-embed-text";
  let embedLimit = 2000;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && args[i + 1]) rootDir = path.resolve(args[++i]);
    else if (args[i] === "--db" && args[i + 1]) dbPath = path.resolve(args[++i]);
    else if (args[i] === "--no-extra-repos") noExtraRepos = true;
    else if (args[i] === "--embed") doEmbed = true;
    else if (args[i] === "--embed-only") {
      doEmbed = true;
      embedOnly = true;
    } else if (args[i] === "--force") force = true;
    else if (args[i] === "--model" && args[i + 1]) embedModel = args[++i];
    else if (args[i] === "--limit" && args[i + 1]) embedLimit = Math.max(1, parseInt(args[++i], 10) || 2000);
  }

  const discourseStore = kg.standards.createDiscourseStore();
  const codeStore = kg.standards.createCodeStore(dbPath);
  if (!codeStore.isAvailable()) {
    console.error("SQLite (node:sqlite) is unavailable in this Node runtime.");
    process.exit(1);
  }

  let saved = { ok: true, stats: codeStore.getStats() };
  let durationMs = 0;
  let extraRepos = [];
  let topOwners = [];
  let auditSummary = null;

  if (!embedOnly) {
    const gitHead = detectGitHead(rootDir);
    const indexed = kg.standards.codeBridge.indexCodebase({
      rootDir,
      discourseStore: discourseStore.isAvailable() ? discourseStore : null,
      gitHead,
      extraRepos: noExtraRepos ? [] : undefined,
    });
    saved = codeStore.replaceIndex(indexed);
    durationMs = indexed.meta.durationMs;
    extraRepos = indexed.meta.extraRepos || [];
    auditSummary = indexed.contractAudit
      ? {
          totalFindings: indexed.contractAudit.totalFindings,
          countsByKind: indexed.contractAudit.countsByKind,
        }
      : null;
    const ownerCounts = {};
    for (const f of indexed.files) {
      ownerCounts[f.ownerNodeId] = (ownerCounts[f.ownerNodeId] || 0) + 1;
    }
    topOwners = Object.entries(ownerCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([owner, files]) => `${owner}:${files}`);
  }

  let embeddingResult = null;
  if (doEmbed) {
    embeddingResult = await embedIndexedCode(codeStore, {
      model: embedModel,
      force,
      limit: embedLimit,
    });
  }

  console.log(
    JSON.stringify(
      {
        ok: saved.ok && (!embeddingResult || embeddingResult.ok),
        dbPath: codeStore.dbPath,
        durationMs,
        extraRepos,
        topOwners,
        auditSummary,
        embedding: embeddingResult,
        stats: codeStore.getStats(),
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("[index-code-graph] fatal:", err);
  process.exit(1);
});
