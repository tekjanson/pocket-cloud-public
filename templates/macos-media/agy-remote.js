#!/usr/bin/env node
// POCKET_CLOUD_AGY_REMOTE_SHIM
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const readline = require("readline");

const HOME = process.env.HOME || os.homedir();
const ENV_FILE = path.join(HOME, ".cluster", "node.env");

function loadClusterEnv() {
  const out = {};
  try {
    const raw = fs.readFileSync(ENV_FILE, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 1) continue;
      const k = trimmed.slice(0, eq).trim();
      let v = trimmed.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
      }
      out[k] = v;
    }
  } catch {}
  return out;
}

const clusterEnv = loadClusterEnv();
const AGENT_PORT = parseInt(process.env.AGENT_PORT || clusterEnv.AGENT_PORT || clusterEnv.PORT || "8080", 10) || 8080;
const CLUSTER_TOKEN = (process.env.CLUSTER_TOKEN || clusterEnv.CLUSTER_TOKEN || "").trim();

function httpJson(method, apiPath, body = null, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (CLUSTER_TOKEN) headers["X-Cluster-Token"] = CLUSTER_TOKEN;
    let payload = null;
    if (body !== null && body !== undefined && method !== "GET" && method !== "HEAD") {
      payload = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: AGENT_PORT,
        path: apiPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = text;
          try {
            data = JSON.parse(text);
          } catch {}
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function streamChatRun(runId) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (CLUSTER_TOKEN) headers["X-Cluster-Token"] = CLUSTER_TOKEN;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: AGENT_PORT,
        path: `/api/agy/stream/${encodeURIComponent(runId)}`,
        method: "GET",
        headers,
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const errChunks = [];
          res.on("data", (c) => errChunks.push(c));
          res.on("end", () => {
            reject(new Error(`Stream HTTP ${res.statusCode}: ${Buffer.concat(errChunks).toString("utf8")}`));
          });
          return;
        }
        let buf = "";
        let finalPayload = null;
        let wroteText = false;
        const processChunkText = (chunkText) => {
          buf += chunkText;
          let sep;
          while ((sep = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            for (const line of block.split(/\r?\n/)) {
              if (!line.startsWith("data:")) continue;
              let ev;
              try {
                ev = JSON.parse(line.slice(5).trim());
              } catch {
                continue;
              }
              if (ev.type === "delta" && ev.text) {
                process.stdout.write(ev.text);
                wroteText = true;
              } else if (ev.type === "tool" && ev.tool) {
                process.stderr.write(`\n[tool:${ev.tool.name} ${ev.tool.state}]\n`);
              } else if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") {
                finalPayload = ev;
              }
            }
          }
        };
        res.setEncoding("utf8");
        res.on("data", processChunkText);
        res.on("end", () => {
          if (wroteText) process.stdout.write("\n");
          if (finalPayload && (finalPayload.type === "error" || finalPayload.type === "cancelled")) {
            return reject(new Error(finalPayload.error || `AGY run ${finalPayload.type}`));
          }
          resolve(finalPayload || { type: "done" });
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function runPromptTurn(opts) {
  const started = await httpJson(
    "POST",
    "/api/agy/chat",
    {
      prompt: opts.prompt,
      model: opts.model || undefined,
      workspace: opts.workspace || undefined,
      mode: opts.mode || "auto",
      sessionId: opts.sessionId || undefined,
      host: opts.host || undefined,
      source: "mac-agy-cli",
    },
    30000
  );
  if (!started.ok || !started.data || !started.data.runId) {
    throw new Error((started.data && started.data.error) || `HTTP ${started.status}: ${JSON.stringify(started.data)}`);
  }
  const { runId, sessionId, hostNodeId } = started.data;
  if (!opts.quietMeta) {
    process.stderr.write(`[agy host=${hostNodeId || "?"} session=${sessionId || "?"}]\n`);
  }
  await streamChatRun(runId);
  return { sessionId, hostNodeId };
}

function printHelp() {
  console.log(`agy (Pocket Cloud remote proxy for OS X 10.9.5)

Usage:
  agy                              Interactive chat REPL (via cluster AGY host)
  agy -p "<prompt>" [options]      Run one-shot prompt and stream output
  agy "<prompt>" [options]         Run one-shot prompt and stream output
  agy info                         Show active AGY host and cluster AGY status
  agy models                       List available AGY models
  agy usage [--refresh]            Show AGY quota usage
  agy workspaces                   List AGY workspaces on active host
  agy sessions                     List AGY chat sessions
  agy --version                    Print proxy version

Options:
  --model <id>         Model id to use
  --workspace <name>   Workspace name on the AGY host
  --session <id>       Continue an existing AGY session
  --mode <auto|plan|safe>  Execution mode (default: auto)
  --host <nodeId>      Target a specific AGY host node`);
}

async function printInfo() {
  const r = await httpJson("GET", "/api/agy/info");
  if (!r.ok) throw new Error(JSON.stringify(r.data));
  const d = r.data || {};
  console.log(
    `AGY Core: ${d.available ? "AVAILABLE" : "UNAVAILABLE"} | host=${d.activeHost || "-"} | version=${d.agyVersion || "-"} | defaultModel=${d.defaultModel || "-"} | queuePending=${d.queuePendingCount || 0}`
  );
  for (const h of d.hosts || []) {
    console.log(`  - ${h.nodeId} (${h.platform || "?"}) v${h.agyVersion || "?"} lan=${h.lanIp || "-"} ts=${h.tailscaleIp || "-"}`);
  }
}

async function printModels() {
  const r = await httpJson("GET", "/api/agy/models");
  if (!r.ok) throw new Error(JSON.stringify(r.data));
  console.log(`Default model: ${r.data.defaultModel || "-"}`);
  for (const m of r.data.models || []) {
    console.log(`- ${String(m.id || "").padEnd(28)} ${m.label || ""}`);
  }
}

async function printUsage(refresh) {
  const r = await httpJson("GET", "/api/agy/usage" + (refresh ? "?refresh=1" : ""));
  if (!r.ok) throw new Error(JSON.stringify(r.data));
  const d = r.data || {};
  console.log(`AGY Usage (host=${d.hostNodeId || "-"}, fetched=${d.fetchedAt || "-"}, ${d.cached ? "cached" : "fresh"})`);
  for (const g of d.groups || []) {
    console.log(`\n${g.name}`);
    for (const b of g.buckets || []) {
      const win = b.window ? ` [${b.window}]` : "";
      const rst = b.resetTime ? ` (resets ${b.resetTime})` : "";
      console.log(`  - ${b.name}${win}: ${b.remainingPct}% remaining${rst}`);
    }
  }
}

async function printWorkspaces() {
  const r = await httpJson("GET", "/api/agy/workspaces");
  if (!r.ok) throw new Error(JSON.stringify(r.data));
  for (const w of r.data.workspaces || []) {
    console.log(`- ${String(w.name || "").padEnd(32)} ${w.path}${w.isGit ? " [git]" : ""}`);
  }
}

async function printSessions() {
  const r = await httpJson("GET", "/api/agy/sessions");
  if (!r.ok) throw new Error(JSON.stringify(r.data));
  for (const s of r.data.sessions || []) {
    console.log(`- [${s.id}] ${s.title} (${s.workspaceName}, ${s.model}, ${s.messageCount} msgs)`);
  }
}

async function startRepl(initialOpts) {
  let sessionId = initialOpts.sessionId || null;
  let model = initialOpts.model || null;
  let workspace = initialOpts.workspace || null;
  let mode = initialOpts.mode || "auto";
  let host = initialOpts.host || null;

  await printInfo().catch((err) => {
    console.error(`[agy] Warning: ${err.message}`);
  });
  console.log("Interactive remote AGY shell. Commands: /new, /model <id>, /workspace <name>, /sessions, /info, /help, /exit");

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "agy> " });
  rl.prompt();
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) {
      rl.prompt();
      continue;
    }
    if (line === "/exit" || line === "/quit") break;
    if (line === "/help") {
      console.log("Commands: /new, /model <id>, /workspace <name>, /sessions, /info, /exit");
      rl.prompt();
      continue;
    }
    if (line === "/new") {
      sessionId = null;
      console.log("Started fresh session.");
      rl.prompt();
      continue;
    }
    if (line.startsWith("/model ")) {
      model = line.slice(7).trim() || null;
      console.log(`Model set to: ${model || "default"}`);
      rl.prompt();
      continue;
    }
    if (line.startsWith("/workspace ")) {
      workspace = line.slice(11).trim() || null;
      console.log(`Workspace set to: ${workspace || "default"}`);
      rl.prompt();
      continue;
    }
    if (line === "/sessions") {
      await printSessions().catch((e) => console.error(`Error: ${e.message}`));
      rl.prompt();
      continue;
    }
    if (line === "/info") {
      await printInfo().catch((e) => console.error(`Error: ${e.message}`));
      rl.prompt();
      continue;
    }
    try {
      const res = await runPromptTurn({ prompt: line, model, workspace, mode, sessionId, host });
      if (res && res.sessionId) sessionId = res.sessionId;
    } catch (err) {
      console.error(`Error: ${err.message}`);
    }
    rl.prompt();
  }
  rl.close();
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log("agy-remote 1.0 (Pocket Cloud proxy)");
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return;
  }

  let model = null;
  let workspace = null;
  let sessionId = null;
  let mode = "auto";
  let host = null;
  let promptFlag = null;
  const free = [];

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if ((a === "-p" || a === "--prompt") && argv[i + 1] !== undefined) promptFlag = argv[++i];
    else if (a === "--model" && argv[i + 1] !== undefined) model = argv[++i];
    else if (a === "--workspace" && argv[i + 1] !== undefined) workspace = argv[++i];
    else if (a === "--session" && argv[i + 1] !== undefined) sessionId = argv[++i];
    else if (a === "--mode" && argv[i + 1] !== undefined) mode = argv[++i];
    else if (a === "--host" && argv[i + 1] !== undefined) host = argv[++i];
    else if (a === "--refresh") free.push(a);
    else free.push(a);
  }

  if (promptFlag !== null) {
    await runPromptTurn({ prompt: promptFlag, model, workspace, mode, sessionId, host });
    return;
  }

  const sub = free[0];
  if (!sub) {
    await startRepl({ model, workspace, mode, sessionId, host });
    return;
  }

  if (free.length === 1 && sub === "info") return await printInfo();
  if (free.length === 1 && sub === "models") return await printModels();
  if (sub === "usage" && free.every((x) => x === "usage" || x === "--refresh")) {
    return await printUsage(free.includes("--refresh"));
  }
  if (free.length === 1 && sub === "workspaces") return await printWorkspaces();
  if (free.length === 1 && sub === "sessions") return await printSessions();

  const text = free.filter((x) => x !== "--refresh").join(" ").trim();
  await runPromptTurn({ prompt: text, model, workspace, mode, sessionId, host });
}

main().catch((err) => {
  console.error(`agy error: ${err.message}`);
  process.exit(1);
});
