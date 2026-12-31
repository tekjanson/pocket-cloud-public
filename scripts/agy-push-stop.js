#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

function readStdinUtf8() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function truncateText(str, maxLen) {
  const clean = String(str || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

function resolveClusterToken(clusterDir) {
  if (process.env.CLUSTER_TOKEN && String(process.env.CLUSTER_TOKEN).trim()) {
    return String(process.env.CLUSTER_TOKEN).trim();
  }
  for (const name of ["cluster.env", "node.env"]) {
    try {
      const raw = fs.readFileSync(path.join(clusterDir, name), "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const m = line.match(/^\s*CLUSTER_TOKEN\s*=\s*(.+?)\s*$/);
        if (m) return m[1].replace(/^['"]|['"]$/g, "").trim();
      }
    } catch {}
  }
  return "";
}

async function main() {
  const rawInput = readStdinUtf8();
  process.stdout.write("{}\n");

  if (process.env.POCKET_CLOUD_AGY === "1" || process.env.POCKET_CLOUD_SUPPRESS_PUSH === "1") {
    return;
  }

  let hookPayload = {};
  try {
    hookPayload = rawInput.trim() ? JSON.parse(rawInput) : {};
  } catch {
    hookPayload = {};
  }

  const reason = String(hookPayload.terminationReason || "");
  if (reason === "USER_CANCELED" || hookPayload.fullyIdle === false) {
    return;
  }

  const wsPathRaw =
    hookPayload.cwd ||
    (Array.isArray(hookPayload.workspacePaths) && hookPayload.workspacePaths[0]) ||
    "AGY";
  const wsNameRaw = path.basename(String(wsPathRaw));
  if (String(wsPathRaw) === os.tmpdir() || wsNameRaw === "captures") {
    return;
  }
  const lastInputTrimmed = String(hookPayload.lastUserInput || "").trim();
  if (
    /^(\[Cross-Surface Continuity Capsule\]|\[Surface handoff:|\[Live Pocket Call|You are Pocket Call|You are Tom Riddle's Diary|You are Pocket Cloud AI|You are an asynchronous Pocket Call|You are executing an approved background workload|Cluster & Knowledge Graph overview:)/i.test(
      lastInputTrimmed
    )
  ) {
    return;
  }

  const clusterDir = path.join(os.homedir(), ".cluster");
  let prefs = {};
  try {
    prefs = JSON.parse(fs.readFileSync(path.join(clusterDir, "agy-prefs.json"), "utf8"));
  } catch {
    prefs = {};
  }
  const push = (prefs && prefs.push) || {};

  const isErr =
    Boolean(hookPayload.error) ||
    ["ERROR", "MAX_INVOCATIONS", "MAX_FORCED_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED", "TERMINAL_CUSTOM_HOOK"].includes(reason);
  if (push.mode === "attention" && !isErr) {
    return;
  }

  const wsName = path.basename(String(wsPathRaw)) || "AGY";
  const title = truncateText(`AGY ${isErr ? "Error" : "Done"}: ${wsName}`, 120);
  let message = "";
  if (hookPayload.error) {
    message = truncateText(hookPayload.error, 240);
  } else if (isErr && reason) {
    message = `Stopped (${reason})`;
  } else if (hookPayload.lastUserInput) {
    message = `Finished: "${truncateText(hookPayload.lastUserInput, 200)}"`;
  } else {
    message = "Turn completed.";
  }

  if (typeof global.fetch !== "function") {
    return;
  }

  const agentUrl = String(process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");
  const clusterToken = resolveClusterToken(clusterDir);
  const headers = { "Content-Type": "application/json" };
  if (clusterToken) headers["X-Cluster-Token"] = clusterToken;

  try {
    await fetch(`${agentUrl}/api/agy/notify/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title,
        message,
        priority: isErr ? 4 : 3,
        tags: isErr ? ["warning", "robot"] : ["white_check_mark", "robot"],
        app: "agy",
        category: "AGY_SESSION",
        collapseId: `agy-cli-${wsName}`.slice(0, 64),
        targetUrl: "/#agy",
        data: { tab: "agy", url: "/#agy", workspace: wsName },
      }),
      signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(4000) : undefined,
    });
  } catch {}
}

main().catch(() => {
  try {
    process.stdout.write("{}\n");
  } catch {}
});
