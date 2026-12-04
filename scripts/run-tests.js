#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const SKIP_DIRS = new Set(["node_modules", ".git", ".cache", ".cluster", "vendor", "build", "tmp"]);

function collectTestFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name) || ent.name.startsWith("__")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectTestFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith(".test.js")) {
      out.push(path.relative(REPO_ROOT, full));
    }
  }
  return out;
}

function discoverAllTests(filter) {
  const files = [
    ...collectTestFiles(path.join(REPO_ROOT, "shared")),
    ...collectTestFiles(path.join(REPO_ROOT, "controller")),
    ...collectTestFiles(path.join(REPO_ROOT, "apps")),
  ].sort();
  if (!filter) return files;
  const needle = String(filter).toLowerCase();
  return files.filter((f) => f.toLowerCase().includes(needle));
}

function runOneTest(relPath) {
  return new Promise((resolve) => {
    const abs = path.join(REPO_ROOT, relPath);
    const src = fs.readFileSync(abs, "utf8");
    const useNodeTest = /require\s*\(\s*["']node:test["']\s*\)/.test(src);
    const args = useNodeTest ? ["--test", relPath] : [relPath];
    const t0 = Date.now();
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => {
      resolve({
        file: relPath,
        runner: useNodeTest ? "node --test" : "node",
        ok: code === 0,
        code: code ?? 1,
        durationMs: Date.now() - t0,
        output: (stderr || stdout).trim(),
      });
    });
  });
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  let filter = "";
  let jsonOut = false;
  let concurrency = 2;

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--filter" && args[i + 1]) {
      filter = args[++i];
    } else if (args[i] === "--json") {
      jsonOut = true;
    } else if (args[i] === "--jobs" && args[i + 1]) {
      concurrency = Math.max(1, parseInt(args[++i], 10) || 4);
    } else if (args[i] === "--help" || args[i] === "-h") {
      console.log("Usage: node scripts/run-tests.js [--filter <substr>] [--jobs N] [--json]");
      return;
    }
  }

  const files = discoverAllTests(filter);
  if (!files.length) {
    console.error("No test files matched.");
    process.exit(1);
  }

  const t0 = Date.now();
  const results = await runPool(files, concurrency, runOneTest);
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const totalMs = Date.now() - t0;

  if (jsonOut) {
    console.log(JSON.stringify({ ok: failed === 0, total: results.length, passed, failed, durationMs: totalMs, results }, null, 2));
  } else {
    for (const r of results) {
      const badge = r.ok ? "PASS" : "FAIL";
      console.log(`  [${badge}] ${String(r.durationMs).padStart(5)}ms  ${r.file} (${r.runner})`);
      if (!r.ok && r.output) {
        const tail = r.output.split("\n").slice(-15).map((l) => `    ${l}`).join("\n");
        console.log(tail);
      }
    }
    console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed in ${totalMs}ms`);
  }

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
