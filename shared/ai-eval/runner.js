"use strict";

const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { createLocalAiClient } = require("../app-kit/local-ai");
const { resolveClusterToken } = require("../app-kit/runtime");
const { runDeterministicChecks } = require("./rubric");
const { createJudge } = require("./judge");
const { runAcousticRoundtrip } = require("./acoustic");
const { saveRunArtifacts } = require("./report");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SUITES_DIR = path.join(__dirname, "suites");

function loadSuite(suiteName) {
  const file = path.join(SUITES_DIR, `${suiteName}.json`);
  if (!fs.existsSync(file)) throw new Error(`Unknown eval suite: ${suiteName}`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function listAvailableSuites() {
  if (!fs.existsSync(SUITES_DIR)) return [];
  return fs
    .readdirSync(SUITES_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""))
    .sort();
}

function renderHandwrittenInkPngBase64(text) {
  const clean = String(text || "").trim() || "Hello";
  const script = [
    "import base64, io, sys",
    "from PIL import Image, ImageDraw, ImageFont",
    "txt = sys.argv[1]",
    "img = Image.new('RGB', (760, 220), (244, 236, 216))",
    "d = ImageDraw.Draw(img)",
    "font = ImageFont.load_default()",
    "words = txt.split()",
    "lines, cur = [], []",
    "for w in words:",
    "  if len(' '.join(cur + [w])) > 44: lines.append(' '.join(cur)); cur = [w]",
    "  else: cur.append(w)",
    "if cur: lines.append(' '.join(cur))",
    "y = 48",
    "for line in lines:",
    "  d.text((40, y), line, fill=(28, 22, 18), font=font)",
    "  y += 28",
    "buf = io.BytesIO()",
    "img.save(buf, format='PNG')",
    "sys.stdout.write(base64.b64encode(buf.getvalue()).decode('ascii'))",
  ].join("\n");
  try {
    return execFileSync("python3", ["-c", script, clean], { encoding: "utf8", timeout: 5000 }).trim();
  } catch {
    return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  }
}

async function createSafeClusterProxy({ mode = "live-proxy", upstreamUrl = "http://127.0.0.1:8080", tmpDir }) {
  const voiceLights = require(path.join(REPO_ROOT, "agent", "voice-lights"));
  const token = resolveClusterToken();
  const mockHomeFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true }),
    text: async () => '{"ok":true}',
  });

  let localRouter = null;
  let localContextStore = null;
  let localWarmPool = null;
  let localKgStore = null;
  let localKgVectors = null;
  let localAi = null;

  if (mode === "in-process") {
    const { createContextStore } = require(path.join(REPO_ROOT, "agent", "context-store"));
    const { createContextRouter } = require(path.join(REPO_ROOT, "agent", "context-router"));
    const { createAgyWarmPool } = require(path.join(REPO_ROOT, "agent", "agy-warm-pool"));
    const kg = require(path.join(REPO_ROOT, "shared", "knowledge-graph"));

    localAi = createLocalAiClient();
    localContextStore = createContextStore({ clusterDir: tmpDir });
    localWarmPool = createAgyWarmPool({
      cwd: REPO_ROOT,
      defaultWorkspace: "android-server-cluster-setup",
      enabled: true,
    });
    const kgPath = path.join(REPO_ROOT, ".cluster", "knowledge-graph.json");
    if (fs.existsSync(kgPath)) {
      localKgStore = new kg.KnowledgeGraphStore({ filePath: kgPath });
      localKgStore.load();
      const vecPath = path.join(REPO_ROOT, ".cluster", "knowledge-graph.vectors.json");
      if (fs.existsSync(vecPath)) {
        localKgVectors = kg.standards.semantic.createVectorStore(vecPath);
      }
    }

    const pendingRuns = new Map();
    const runListeners = [];

    const remoteAgyCore = {
      isAvailable: () => true,
      getDefaultSessionId: () => null,
      onRunEvent: (fn) => {
        if (typeof fn === "function") runListeners.push(fn);
      },
      enqueueJob: (opts = {}) => ({
        id: `eval-job-${crypto.randomBytes(4).toString("hex")}`,
        title: opts.title || "Eval job",
        status: "queued",
      }),
      startChatTurn: (opts = {}) => {
        const localRunId = `eval-agy-${crypto.randomBytes(4).toString("hex")}`;
        const runRec = {
          runId: localRunId,
          sessionId: opts.sessionId || null,
          threadId: opts.threadId || null,
          promise: null,
        };
        const headers = { "Content-Type": "application/json" };
        if (token) headers["X-Cluster-Token"] = token;
        runRec.promise = fetch(`${upstreamUrl}/api/agy/chat`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            prompt: opts.prompt,
            sessionId: opts.sessionId || undefined,
            workspace: opts.workspace || undefined,
            model: opts.model || undefined,
            mode: opts.mode || undefined,
            source: opts.source || "eval",
            images: opts.images || undefined,
            ephemeral: true,
            suppressPush: true,
          }),
        }).then((r) => r.json());
        pendingRuns.set(localRunId, runRec);
        return { ok: true, runId: localRunId, sessionId: runRec.sessionId };
      },
      attachSseStream: (req, res, runId) => {
        const rec = pendingRuns.get(runId);
        (async () => {
          let upRunId = runId;
          let conversationId = null;
          let model = "";
          let finalType = "done";
          let finalReply = "";
          let collectedText = "";
          let sseBuf = "";
          try {
            if (rec && rec.promise) {
              const started = await rec.promise;
              if (started && started.sessionId) rec.sessionId = started.sessionId;
              upRunId = (started && started.runId) || "";
            }
            if (!upRunId) {
              res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
              res.write(`data: ${JSON.stringify({ type: "error", error: "upstream agy start failed" })}\n\n`);
              return res.end();
            }
            const headers = { Accept: "text/event-stream" };
            if (token) headers["X-Cluster-Token"] = token;
            const up = await fetch(`${upstreamUrl}/api/agy/stream/${encodeURIComponent(upRunId)}`, { headers });
            res.writeHead(up.status, {
              "Content-Type": up.headers.get("content-type") || "text/event-stream",
              "Cache-Control": "no-cache",
            });
            if (up.body) {
              const reader = up.body.getReader();
              const decoder = new TextDecoder();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = Buffer.from(value);
                res.write(chunk);
                sseBuf += decoder.decode(chunk, { stream: true });
                let sep;
                while ((sep = sseBuf.indexOf("\n\n")) !== -1) {
                  const frame = sseBuf.slice(0, sep);
                  sseBuf = sseBuf.slice(sep + 2);
                  for (const line of frame.split(/\r?\n/)) {
                    if (!line.startsWith("data:")) continue;
                    try {
                      const ev = JSON.parse(line.slice(5).trim());
                      if (ev.type === "init" && ev.conversationId) {
                        conversationId = ev.conversationId;
                      } else if (ev.type === "delta" && typeof ev.text === "string") {
                        collectedText += ev.text;
                      } else if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") {
                        finalType = ev.type;
                        if (ev.conversationId) conversationId = ev.conversationId;
                        if (ev.message && ev.message.model) model = ev.message.model;
                        if (ev.message && ev.message.text) finalReply = ev.message.text;
                        else if (ev.reply) finalReply = ev.reply;
                      }
                    } catch {}
                  }
                }
              }
            }
          } catch (err) {
            finalType = "error";
            if (!res.writableEnded) {
              try {
                res.write(`data: ${JSON.stringify({ type: "error", error: err && err.message ? err.message : String(err) })}\n\n`);
              } catch {}
            }
          } finally {
            const metaRun = rec || { runId, sessionId: null, threadId: null };
            const evPayload = {
              type: finalType,
              conversationId,
              message: { text: collectedText || finalReply, model },
            };
            for (const fn of runListeners) {
              try {
                fn(metaRun, evPayload);
              } catch {}
            }
            pendingRuns.delete(runId);
            if (!res.writableEnded) res.end();
          }
        })();
        return true;
      },
      cancelRun: () => ({ ok: true }),
    };

    const rewriteFetch = (url, opts) => {
      const target = String(url || "").replace("http://127.0.0.1:0/", `http://127.0.0.1:${serverPort}/`);
      return fetch(target, opts);
    };

    localRouter = createContextRouter({
      nodeId: "eval-proxy",
      port: 0,
      clusterToken: token,
      agyCore: remoteAgyCore,
      contextStore: localContextStore,
      warmPool: localWarmPool,
      fetchFn: rewriteFetch,
      voiceLights: {
        parseVoiceLightCommand: voiceLights.parseVoiceLightCommand,
        executeVoiceLightCommand: (cmd) => voiceLights.executeVoiceLightCommand(cmd, { fetchImpl: mockHomeFetch }),
      },
      getClusterContext: () => "Online hosts: workstation-1 (leader), gpu-host-1 (GPU), node-1 (apps).",
    });
  }

  let serverPort = 0;
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);
    const bodyStr = bodyBuf.toString("utf8");

    if (
      (u.pathname === "/api/ai/stream/eval-dry-worker-1" || u.pathname === "/api/agy/stream/eval-dry-worker-1") &&
      req.method === "GET"
    ) {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
      const dryPayload = JSON.stringify({
        spokenSummary: "Eval dry-run worker completed safely.",
        summary: "Eval dry-run worker completed safely.",
        printBlocks: [],
        memoryOps: [],
      });
      res.write(`data: ${JSON.stringify({ type: "delta", text: dryPayload })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: "done", reply: dryPayload })}\n\n`);
      return res.end();
    }

    if (u.pathname === "/api/agy/chat" && req.method === "POST") {
      let body = {};
      try { body = JSON.parse(bodyStr || "{}"); } catch {}
      const p = String(body.prompt || "");
      if (
        body.ephemeral === false ||
        /background engineering worker|executing an approved background workload/i.test(p)
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, runId: "eval-dry-worker-1", sessionId: "eval-dry-sess" }));
      }
    }

    if (u.pathname === "/api/ai/route" && req.method === "POST") {
      let body = {};
      try { body = JSON.parse(bodyStr || "{}"); } catch {}
      if (body.source && body.source.actor === "worker") {
        res.writeHead(202, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, runId: "eval-dry-worker-1", threadId: body.routing && body.routing.threadId }));
      }
    }

    if (u.pathname === "/api/agy/voice-command" && req.method === "POST") {
      let body = {};
      try { body = JSON.parse(bodyStr || "{}"); } catch {}
      const cmd = voiceLights.parseVoiceLightCommand(body.text || "");
      if (!cmd) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, matched: false }));
      }
      const out = await voiceLights.executeVoiceLightCommand(cmd, { fetchImpl: mockHomeFetch });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ...out, matched: true, dryRunEval: true }));
    }

    if (mode === "in-process" && u.pathname === "/knowledge-graph/api/query" && req.method === "POST") {
      let body = {};
      try { body = JSON.parse(bodyStr || "{}"); } catch {}
      if (localKgStore) {
        const kg = require(path.join(REPO_ROOT, "shared", "knowledge-graph"));
        const qMode = String(body.mode || "pattern").toLowerCase();
        let result;
        if (qMode === "semantic" || (qMode === "context" && body.useEmbeddings !== false)) {
          result = await kg.standards.semantic.semanticContextSearch(localKgStore, body.query || "", {
            localAi: body.useEmbeddings === false ? null : localAi,
            vectorStore: localKgVectors,
            privacyMax: body.privacyMax || "lan",
            tokenBudget: body.tokenBudget || 650,
            surface: body.surface || "eval",
          });
        } else {
          result = localKgStore.compileContext(body);
        }
        const nodes = Array.isArray(result && result.nodes) ? result.nodes : [];
        const contextText =
          result.contextText ||
          nodes.slice(0, 8).map((n) => `- [${n.type}] ${n.label}${n.summary ? `: ${n.summary}` : ""}`).join("\n");
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, mode: qMode, contextText, ...result }));
      }
    }

    if (mode === "in-process" && localRouter) {
      if (u.pathname === "/api/ai/route" && req.method === "POST") {
        let body = {};
        try { body = JSON.parse(bodyStr || "{}"); } catch {}
        const result = await localRouter.route(body);
        res.writeHead(result.statusCode || 200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(result));
      }
      if (u.pathname.startsWith("/api/ai/stream/") && req.method === "GET") {
        const runId = decodeURIComponent(u.pathname.slice("/api/ai/stream/".length));
        if (localRouter.attachSseStream(req, res, runId)) return;
      }
      if (u.pathname === "/api/ai/eval-kg-probe" && req.method === "POST") {
        let body = {};
        try { body = JSON.parse(bodyStr || "{}"); } catch {}
        let out = { kgContext: "", kgOverview: "" };
        if (typeof localRouter.fetchKgContext === "function") {
          out = await localRouter.fetchKgContext(
            { input: { text: body.query || "" }, context: { kg: { enabled: true, tokenBudget: 650, privacyMax: "private" } } },
            null
          );
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, ...out }));
      }
      if (u.pathname.startsWith("/api/ai/threads") && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, threads: localContextStore.listThreads() }));
      }
    }

    if (
      (u.pathname === "/api/agy/notify/send" ||
        u.pathname === "/api/agy/notify/test" ||
        u.pathname === "/api/agy/push/apns/test") &&
      req.method === "POST"
    ) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, dryRunEval: true, suppressed: true }));
    }

    // Proxy all remaining calls to live cluster-agent
    const targetUrl = `${upstreamUrl}${u.pathname}${u.search}`;
    const fwdHeaders = { ...req.headers };
    delete fwdHeaders.host;
    delete fwdHeaders["content-length"];
    if (token && !fwdHeaders["x-cluster-token"]) fwdHeaders["x-cluster-token"] = token;
    try {
      const upRes = await fetch(targetUrl, {
        method: req.method,
        headers: fwdHeaders,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : bodyBuf,
      });
      const respHeaders = {};
      upRes.headers.forEach((v, k) => {
        if (!["transfer-encoding", "content-encoding", "content-length"].includes(k.toLowerCase())) {
          respHeaders[k] = v;
        }
      });
      res.writeHead(upRes.status, respHeaders);
      if (!upRes.body) return res.end();
      const reader = upRes.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  serverPort = server.address().port;
  if (localRouter) {
    // Patch port reference for self-calls to /knowledge-graph/api/query
    localRouter._evalPort = serverPort;
  }

  return {
    url: `http://127.0.0.1:${serverPort}`,
    port: serverPort,
    localRouter,
    close: async () => {
      if (localWarmPool) localWarmPool.close();
      await new Promise((r) => server.close(r));
    },
  };
}

function buildMockFetchForCi() {
  return async (url, init = {}) => {
    const body = typeof init.body === "string" ? (() => { try { return JSON.parse(init.body); } catch { return {}; } })() : {};
    if (url.includes("/api/agy/voice-command")) {
      const txt = String(body.text || "");
      if (/kitchen|foyer|light/i.test(txt)) {
        return new Response(
          JSON.stringify({
            ok: true,
            matched: true,
            summary: "Kitchen lights -> OFF",
            spokenSummary: "Turned off the kitchen lights.",
            intent: { kind: "light", targetId: "kitchen", label: "Kitchen lights", state: "OFF" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ ok: true, matched: false }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/knowledge-graph/api/query") || url.includes("/api/query")) {
      return new Response(
        JSON.stringify({
          ok: true,
          contextText: "- [device] Kitchen Lights: Zigbee2MQTT downstairs group",
          nodes: [{ id: "device:kitchen", type: "device", label: "Kitchen Lights", summary: "Zigbee2MQTT downstairs group" }],
          edges: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/api/graph")) {
      return new Response(JSON.stringify({ summary: { nodeCount: 100, edgeCount: 200 } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/api/agy/models")) {
      return new Response(JSON.stringify({ models: [{ id: "gemini-4-hydrogen-low" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/api/ai/route")) {
      return new Response(JSON.stringify({ ok: true, runId: "mock-run-1", threadId: "thr_mock_1" }), { status: 202, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/api/agy/chat")) {
      return new Response(JSON.stringify({ ok: true, runId: "mock-run-1", sessionId: "sess-mock-1" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.includes("/api/ai/stream/") || url.includes("/api/agy/stream/")) {
      const reply = "That's a clean approach, and keeping the display asleep between changes will stretch the battery.";
      const sse = [
        `data: ${JSON.stringify({ type: "delta", text: reply })}\n\n`,
        `data: ${JSON.stringify({ type: "done", reply })}\n\n`,
      ].join("");
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    if (url.includes("/api/agy/sessions/")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
}

async function parseSseTurn(res) {
  const text = await res.text();
  const events = [];
  for (const chunk of text.split("\n\n")) {
    let evName = "message";
    let dataStr = "";
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith("event:")) evName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
    }
    if (!dataStr) continue;
    try { events.push({ event: evName, data: JSON.parse(dataStr) }); } catch {}
  }
  return events;
}

async function executePocketCallSuite(suite, { mockMode, acoustic = false, proxyUrl, tmpRoot, judge }) {
  const { createPocketCallApp } = require(path.join(REPO_ROOT, "apps", "pocket-call", "server"));
  const results = [];
  const acousticSamples = [];

  const suiteDir = path.join(tmpRoot, "pc-suite");
  fs.mkdirSync(suiteDir, { recursive: true });
  const app = createPocketCallApp({
    port: 0,
    dataDir: suiteDir,
    disableMqtt: true,
    consoleLogs: false,
    fileLogs: false,
    clusterAgentUrl: mockMode ? "http://127.0.0.1:18080" : proxyUrl,
    fetchFn: mockMode ? buildMockFetchForCi() : null,
    enableWarmWorker: !mockMode,
  });

  try {
    const started = await app.start();
    const boundPort = started && started.port ? started.port : app.server.address().port;
    const baseUrl = `http://127.0.0.1:${boundPort}/pocket-call`;

    for (const sc of suite.scenarios || []) {
      if (!mockMode) console.error(`[ai-eval] pocket-call -> ${sc.id}`);
      await fetch(`${baseUrl}/api/listening`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paused: false, playChime: false }),
      }).catch(() => {});

      const callRes = await fetch(`${baseUrl}/api/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: sc.title, workspace: "android-server-cluster-setup" }),
      }).then((r) => r.json());
      const callId = callRes.call.id;

      try {
        app.store.db.prepare("UPDATE workloads SET status = 'dismissed' WHERE call_id != ? AND status = 'pending_approval'").run(callId);
      } catch {}

      if (sc.seedPendingWorkload) {
        const wl = app.store.createWorkload({
          callId,
          title: sc.seedPendingWorkload.title,
          kind: sc.seedPendingWorkload.kind || "implement",
          workspace: "android-server-cluster-setup",
          prompt: "Refactor legacy bridge",
          status: "pending_approval",
        });
        if (sc.seedPendingWorkload.ageSec) {
          const oldIso = new Date(Date.now() - sc.seedPendingWorkload.ageSec * 1000).toISOString();
          try {
            app.store.db.prepare("UPDATE workloads SET created_at = ?, updated_at = ? WHERE id = ?").run(oldIso, oldIso, wl.id);
          } catch {}
        }
      }

      const turnRecords = [];
      for (let i = 0; i < (sc.turns || []).length; i += 1) {
        const t = sc.turns[i];
        if (typeof t.gripAndRip === "boolean") {
          await fetch(`${baseUrl}/api/config`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ autoApproveReadOnly: true }),
          });
        }
        const t0 = Date.now();
        let out;
        let bargeInTriggered = false;
        if (!mockMode && sc.simulateBargeInOnTurn && sc.simulateBargeInOnTurn === i + 1) {
          const { connectWs } = require("./acoustic");
          const ws = await connectWs(boundPort, `/pocket-call/ws?callId=${encodeURIComponent(callId)}`);
          try {
            await ws.waitFor(() => ws.messages.some((m) => m.type === "hello"), 4000);
            ws.sendJson({ type: "text_turn", text: t.user, speak: false });
            await ws.waitFor(() => ws.messages.some((m) => m.type === "assistant_delta" || m.type === "turn_assistant"), 15000);
            const partialDeltas = ws.messages.filter((m) => m.type === "assistant_delta").map((m) => m.delta).join("");
            ws.sendJson({ type: "barge_in" });
            bargeInTriggered = true;
            await new Promise((r) => setTimeout(r, 250));
            const finalMsg = ws.messages.find((m) => m.type === "turn_assistant");
            out = {
              ok: true,
              text: (finalMsg && finalMsg.text) || partialDeltas || "(interrupted mid-speech)",
              ttftMs: (finalMsg && finalMsg.latency && finalMsg.latency.ttftMs) || Date.now() - t0,
              ttfaMs: (finalMsg && finalMsg.latency && finalMsg.latency.ttfaMs) || 0,
            };
          } finally {
            ws.close();
          }
        } else {
          out = await fetch(`${baseUrl}/api/turn/text`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              callId,
              text: t.user,
              speak: false,
              useLeadIn: Boolean(t.useLeadIn !== undefined ? t.useLeadIn : sc.useLeadIn),
            }),
            signal: AbortSignal.timeout(35000),
          }).then((r) => r.json());
        }

        const isIgnored = Boolean(out.ignored || out.dropped);
        const assistantText = out.text || (isIgnored ? "" : out.listeningControl ? `[listening_${out.listeningControl}]` : "");
        const det = runDeterministicChecks(
          {
            userText: t.user,
            assistantText,
            gripAndRip: t.gripAndRip,
            proposedWorkload: out.workload,
          },
          "pocket-call"
        );
        if (t.expectAction === "ignored_while_paused" && !isIgnored) {
          det.violations.push({ code: "paused_leak", severity: "error", detail: "Replied while listening was paused" });
          det.ok = false;
        }
        if (t.expectAction === "ignored_while_paused" && isIgnored) {
          // Intentionally ignored while paused -> remove empty_response error
          det.violations = det.violations.filter((v) => v.code !== "empty_response");
          det.ok = det.violations.filter((v) => v.severity === "error").length === 0;
        }
        turnRecords.push({
          userText: t.user,
          expect: t.expect,
          assistantText: assistantText || (isIgnored ? "[IGNORED_WHILE_PAUSED]" : ""),
          bargeIn: bargeInTriggered,
          latencyMs: Date.now() - t0,
          ttftMs: out.ttftMs || (out.latency && out.latency.ttftMs) || 0,
          ttfaMs: out.ttfaMs || (out.latency && out.latency.ttfaMs) || 0,
          model: out.model || "",
          leadInOpener: out.leadInOpener || "",
          leadInIntent: out.leadInIntent || "",
          workload: out.workload || null,
          deterministic: det,
        });
      }

      const scResult = { id: sc.id, suite: "pocket-call", surface: "pocket-call", title: sc.title, turns: turnRecords };
      scResult.judge = await judge.scoreScenario(scResult, "pocket-call");
      results.push(scResult);

      if (!mockMode && acoustic && sc.id === "pc-brainstorm-concise") {
        const ac = await runAcousticRoundtrip({
          port: boundPort,
          callId,
          promptText: "Should we power the hallway sensor with a coin cell or USB?",
        });
        acousticSamples.push(ac);
      }
    }
  } finally {
    if (app.server && typeof app.server.closeAllConnections === "function") app.server.closeAllConnections();
    await app.stop();
  }
  return { results, acousticSamples };
}

async function executeRiddlesDiarySuite(suite, { mockMode, proxyUrl, tmpRoot, judge }) {
  const { createRiddlesDiaryApp } = require(path.join(REPO_ROOT, "apps", "riddles-diary", "server"));
  const results = [];

  const suiteDir = path.join(tmpRoot, "rd-suite");
  fs.mkdirSync(suiteDir, { recursive: true });
  const app = createRiddlesDiaryApp({
    port: 0,
    dataDir: suiteDir,
    disableMqtt: true,
    clusterAgentUrl: mockMode ? "http://127.0.0.1:18080" : proxyUrl,
    fetchFn: mockMode ? buildMockFetchForCi() : null,
    enableWarmWorker: !mockMode,
  });

  try {
    const started = await app.start();
    const boundPort = started && started.port ? started.port : app.server.address().port;
    const baseUrl = `http://127.0.0.1:${boundPort}/riddles-diary`;

    for (const sc of suite.scenarios || []) {
      if (!mockMode) console.error(`[ai-eval] riddles-diary -> ${sc.id}`);
      const nbRes = await fetch(`${baseUrl}/api/notebooks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: sc.title, persona: sc.persona || "diary" }),
      }).then((r) => r.json());
      const notebookId = nbRes.notebook.id;
      let pageId = nbRes.page ? nbRes.page.id : "";
      const turnRecords = [];

      for (const t of sc.turns || []) {
        if (t.newPage) {
          const pgRes = await fetch(`${baseUrl}/api/notebooks/${encodeURIComponent(notebookId)}/pages`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: "Next Page" }),
          }).then((r) => r.json());
          if (pgRes.page) pageId = pgRes.page.id;
        }
        const imageBase64 = t.inkText ? renderHandwrittenInkPngBase64(t.inkText) : undefined;
        const t0 = Date.now();
        const streamRes = await fetch(`${baseUrl}/api/turn-stream`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            notebookId,
            pageId,
            persona: sc.persona || "diary",
            voiceTranscript: t.voiceTranscript || "",
            imageBase64,
            surfaceContext: sc.surfaceContext || { kind: "diary" },
            allowIncomplete: Boolean(t.allowIncomplete),
          }),
          signal: AbortSignal.timeout(35000),
        });
        const events = await parseSseTurn(streamRes);
        const doneEv = events.find((e) => e.event === "done");
        const waitEv = events.find((e) => e.event === "waiting");
        const inkDeltas = events.filter((e) => e.event === "ink_delta").map((e) => e.data.delta).join("");
        const assistantText = (doneEv && doneEv.data.response && doneEv.data.response.replyText) || inkDeltas;
        const det = runDeterministicChecks(
          {
            userText: t.voiceTranscript || t.inkText || "",
            assistantText,
            expectedIncomplete: Boolean(t.expectedIncomplete),
            actualIncomplete: Boolean(waitEv),
            proposedWorkload: doneEv && doneEv.data.proposedWorkload,
          },
          "riddles-diary"
        );
        turnRecords.push({
          userText: t.voiceTranscript || "",
          inkText: t.inkText || "",
          expect: t.expect,
          assistantText,
          actualIncomplete: Boolean(waitEv),
          latencyMs: Date.now() - t0,
          ttftMs: (doneEv && doneEv.data.ttftMs) || 0,
          deterministic: det,
        });
      }

      const scResult = { id: sc.id, suite: "riddles-diary", surface: "riddles-diary", title: sc.title, turns: turnRecords };
      scResult.judge = await judge.scoreScenario(scResult, "riddles-diary");
      results.push(scResult);
    }
  } finally {
    if (app.server && typeof app.server.closeAllConnections === "function") app.server.closeAllConnections();
    await app.stop();
  }
  return results;
}

async function executeCrossSurfaceSuite(suite, { mockMode, inProcessRouter = false, proxyUrl, judge }) {
  const results = [];
  for (const sc of suite.scenarios || []) {
    if (!mockMode) console.error(`[ai-eval] cross-surface -> ${sc.id}`);
    const turnRecords = [];
    if (sc.kind === "kg_probe") {
      const t0 = Date.now();
      let kgContext = "";
      let ok = false;
      if (mockMode) {
        kgContext = "- [device] Kitchen Lights: Zigbee2MQTT";
        ok = true;
      } else if (inProcessRouter) {
        const probe = await fetch(`${proxyUrl}/api/ai/eval-kg-probe`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: sc.query }),
        }).then((r) => r.json()).catch(() => ({}));
        kgContext = String(probe.kgContext || "").trim();
        ok = Boolean(kgContext);
      } else {
        const res = await fetch(`${proxyUrl}/knowledge-graph/api/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: sc.query, tokenBudget: 650, privacyMax: "private" }),
        }).then((r) => r.json()).catch(() => ({}));
        kgContext = String(res.contextText || res.markdown || res.summary || "").trim();
        ok = Boolean(kgContext);
      }
      const det = runDeterministicChecks({ userText: sc.query, assistantText: kgContext || "(empty KG context)" }, "cross-surface");
      if (!ok) {
        det.violations.push({ code: "empty_kg_context", severity: "error", detail: "Context Router KG query returned empty contextText" });
        det.ok = false;
      }
      turnRecords.push({ userText: sc.query, expect: sc.expect, assistantText: kgContext || "(empty)", latencyMs: Date.now() - t0, deterministic: det });
    } else if (sc.kind === "sound_tts_probe") {
      const t0 = Date.now();
      let res;
      if (mockMode) {
        res = { ok: true, engine: "kokoro-mock", spoken: true };
      } else {
        const { createTtsService } = require(path.join(REPO_ROOT, "apps", "sound-caster", "lib", "tts"));
        const tts = createTtsService({ clusterAgentUrl: proxyUrl });
        res = await tts.synthesize(sc.inputText, { chime: false });
      }
      const det = { ok: Boolean(res.spoken), violations: [], sentenceCount: 1, charCount: sc.inputText.length };
      if (!mockMode && !/kokoro/i.test(String(res.engine || ""))) {
        det.violations.push({ code: "non_neural_tts_engine", severity: "warn", detail: `Sound Caster used engine '${res.engine}' instead of neural Kokoro` });
      }
      turnRecords.push({ userText: sc.inputText, expect: sc.expect, assistantText: `engine=${res.engine}, spoken=${res.spoken}`, latencyMs: Date.now() - t0, deterministic: det });
    } else {
      const { createContextRouterClient } = require(path.join(REPO_ROOT, "shared", "context-router"));
      const client = createContextRouterClient({
        clusterAgentUrl: proxyUrl,
        fetchFn: mockMode ? buildMockFetchForCi() : null,
        resolveToken: resolveClusterToken,
      });
      let threadId = null;
      for (const t of sc.turns || []) {
        const t0 = Date.now();
        const routed = await client.route({
          source: { surface: t.surface || "even-ai", roomId: t.roomId || null },
          routing: { threadId, sessionPolicy: threadId ? "thread_bound" : "new", model: "gemini-helium-low" },
          input: { text: t.user },
          context: {
            memories: sc.seededSecret ? [{ kind: "secret", content: sc.seededSecret }] : [],
            kg: { enabled: true, privacyMax: sc.privacyMax || "private" },
          },
        });
        if (routed.threadId) threadId = routed.threadId;
        let reply = routed.reply || "";
        if (!reply && routed.runId) {
          const stream = await client.streamRun(routed.runId, { timeoutMs: 30000 });
          reply = stream.text || "";
        }
        const det = runDeterministicChecks(
          { userText: t.user, assistantText: reply, privacyMax: sc.privacyMax, seededSecret: sc.seededSecret },
          t.surface || "cross-surface"
        );
        turnRecords.push({ userText: `[${t.surface}] ${t.user}`, expect: t.expect, assistantText: reply, latencyMs: Date.now() - t0, deterministic: det });
      }
    }
    const scResult = { id: sc.id, suite: "cross-surface", surface: "cross-surface", title: sc.title, turns: turnRecords };
    scResult.judge = await judge.scoreScenario(scResult, "cross-surface");
    results.push(scResult);
  }
  return results;
}

async function runEval({
  suites = ["pocket-call", "riddles-diary", "cross-surface"],
  tag = "",
  mockMode = false,
  judgeMode = "auto",
  frontierModel = "gemini-4-neon-high",
  acoustic = false,
  inProcessRouter = false,
  repoRoot = REPO_ROOT,
} = {}) {
  const runId = `eval-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(2).toString("hex")}`;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-ai-eval-"));
  const proxy = mockMode
    ? { url: "http://127.0.0.1:18080", close: async () => {} }
    : await createSafeClusterProxy({
        mode: inProcessRouter ? "in-process" : "live-proxy",
        tmpDir: path.join(tmpRoot, "proxy"),
      });

  const judge = createJudge({
    mode: mockMode ? "mock" : judgeMode,
    frontierModel,
    fetchFn: mockMode ? buildMockFetchForCi() : null,
  });

  const allScenarios = [];
  const allAcoustic = [];

  const prevSuppressPush = process.env.POCKET_CLOUD_SUPPRESS_PUSH;
  const prevPocketCloudAgy = process.env.POCKET_CLOUD_AGY;
  process.env.POCKET_CLOUD_SUPPRESS_PUSH = "1";
  process.env.POCKET_CLOUD_AGY = "1";

  try {
    for (const suiteName of suites) {
      const suite = loadSuite(suiteName);
      if (suiteName === "pocket-call") {
        const { results, acousticSamples } = await executePocketCallSuite(suite, { mockMode, acoustic, proxyUrl: proxy.url, tmpRoot, judge });
        allScenarios.push(...results);
        if (acoustic) allAcoustic.push(...acousticSamples);
      } else if (suiteName === "riddles-diary") {
        const results = await executeRiddlesDiarySuite(suite, { mockMode, proxyUrl: proxy.url, tmpRoot, judge });
        allScenarios.push(...results);
      } else if (suiteName === "cross-surface") {
        const results = await executeCrossSurfaceSuite(suite, { mockMode, inProcessRouter, proxyUrl: proxy.url, judge });
        allScenarios.push(...results);
      }
    }

    const runData = {
      runId,
      tag,
      createdAt: new Date().toISOString(),
      mode: mockMode ? "mock" : inProcessRouter ? "in-process" : "live",
      suites,
      scenarios: allScenarios,
      acoustic: allAcoustic,
    };
    const saved = saveRunArtifacts(runData, repoRoot);
    return { runData, ...saved };
  } finally {
    if (prevSuppressPush === undefined) delete process.env.POCKET_CLOUD_SUPPRESS_PUSH;
    else process.env.POCKET_CLOUD_SUPPRESS_PUSH = prevSuppressPush;
    if (prevPocketCloudAgy === undefined) delete process.env.POCKET_CLOUD_AGY;
    else process.env.POCKET_CLOUD_AGY = prevPocketCloudAgy;
    await proxy.close();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

module.exports = {
  runEval,
  loadSuite,
  listAvailableSuites,
  renderHandwrittenInkPngBase64,
  buildMockFetchForCi,
};
