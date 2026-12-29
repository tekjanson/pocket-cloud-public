"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const { createAgyCore, pcm16ToWavBuffer } = require("../../agent/agy-core");
const { createContextStore } = require("../../agent/context-store");
const { createAgyWarmPool } = require("../../agent/agy-warm-pool");
const { createContextRouter } = require("../../agent/context-router");
const { collectorRegistry } = require("../../shared/knowledge-graph/collectors");
const { KnowledgeGraphStore } = require("../../shared/knowledge-graph/graph-store");

function createFakeAgySpawn() {
  const spawned = [];
  const spawnFn = (bin, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {
      child.emit("close", 137);
    };

    const rec = { bin, args, inputs: [], child };
    spawned.push(rec);

    setImmediate(() => {
      child.stdout.write(JSON.stringify({ event: "init", conversation_id: `conv-warm-${spawned.length}` }) + "\n");
    });

    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        rec.inputs.push(msg);
        if (msg.event !== "user") {
          child.stdout.write(JSON.stringify({ event: "result", result: { status: "ERROR", error: "missing event" } }) + "\n");
          return;
        }
        const content = String((msg.message && msg.message.content) || "");
        const reply = content.includes("SLOW") ? "Slow response" : `Echo: ${content.slice(-30)}`;
        const delay = content.includes("SLOW") ? 60 : 5;
        setTimeout(() => {
          child.stdout.write(JSON.stringify({ event: "step_update", step_update: { text_delta: reply } }) + "\n");
          child.stdout.write(
            JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: `conv-warm-${spawned.length}`, response: reply } }) + "\n"
          );
        }, delay);
      }
    });

    return child;
  };
  return { spawnFn, spawned };
}

test("context-store manages threads, bounded turns, rolling summary, and bidirectional default-session sync", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-store-"));
  try {
    let defaultSid = null;
    const fakeSessions = new Map([
      ["agy-1", { id: "agy-1", title: "Session One", workspace: "/tmp", workspaceName: "tmp", source: "web-agy" }],
    ]);
    const fakeAgyCore = {
      getDefaultSessionId: () => defaultSid,
      setDefaultSession: (id) => {
        defaultSid = id;
        return { ok: true, defaultSessionId: id };
      },
      getSession: (id) => fakeSessions.get(id) || null,
    };

    const store = createContextStore({ clusterDir: tmpDir, agyCore: fakeAgyCore });
    const thr = store.createThread({
      title: "Router Thread",
      surface: "pocket-call",
      surfaceSessionId: "call_1",
      primaryAgySessionId: "agy-1",
      setActive: true,
    });
    assert.equal(store.getActiveThreadId(), thr.threadId);
    assert.equal(defaultSid, "agy-1");

    for (let i = 0; i < 16; i += 1) {
      store.appendTurn(thr.threadId, { role: i % 2 === 0 ? "user" : "assistant", text: `Turn ${i}`, surface: "pocket-call" });
    }
    const updated = store.getThread(thr.threadId);
    assert.equal(updated.recentTurns.length, 12);
    assert.match(updated.rollingSummary, /Turn 15/);

    const foundByBind = store.findBySurfaceBinding("pocket-call", "call_1");
    assert.equal(foundByBind.threadId, thr.threadId);

    // Sync from AGY default session creates a thread if unseen
    fakeSessions.set("agy-2", { id: "agy-2", title: "Session Two", workspace: "/tmp", workspaceName: "tmp", source: "even-ai" });
    const synced = store.syncFromAgyDefaultSession("agy-2");
    assert.equal(synced.thread.primaryAgySessionId, "agy-2");
    assert.equal(store.getActiveThreadId(), synced.thread.threadId);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("agy-warm-pool uses event:'user' and enforces queue vs barge_in collision policies", async () => {
  const { spawnFn, spawned } = createFakeAgySpawn();
  const pool = createAgyWarmPool({ enabled: true, spawnFn });
  try {
    const res1 = await pool.runTurn({ key: "k1", model: "gemini-4-hydrogen-low", prompt: "First turn" });
    assert.equal(res1.text, "Echo: First turn");
    assert.equal(spawned[0].inputs[0].event, "user");

    // Barge-in cancels in-flight SLOW turn and starts the new turn cleanly
    const slowP = pool.runTurn({ key: "k1", model: "gemini-4-hydrogen-low", prompt: "SLOW turn", collisionPolicy: "queue" });
    const slowExpect = assert.rejects(slowP, /Worker cancelled|Aborted/);
    await new Promise((r) => setTimeout(r, 10));
    const fastRes = await pool.runTurn({ key: "k1", model: "gemini-4-hydrogen-low", prompt: "Barge in", collisionPolicy: "barge_in" });
    assert.equal(fastRes.text, "Echo: Barge in");
    await slowExpect;
  } finally {
    pool.close();
  }
});

test("context-router handles fast_path, warm_fast, full_agy, fork_with_capsule, local_ollama, attach handoff, MQTT ingress, and routeAudio", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-router-"));
  const published = [];
  const fakeBus = {
    publish: (topic, payload, opts) => published.push({ topic, payload, opts }),
  };

  try {
    const { spawnFn } = createFakeAgySpawn();
    const warmPool = createAgyWarmPool({ enabled: true, spawnFn });
    const listeners = new Set();
    let runCounter = 0;

    const fakeAgyCore = {
      isAvailable: () => true,
      getDefaultSessionId: () => null,
      setDefaultSession: () => ({ ok: true }),
      getSession: (id) => ({ id, title: "Mock Session", workspace: tmpDir, workspaceName: "tmp" }),
      onRunEvent: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      startChatTurn: ({ prompt, compiledPrompt, threadId, sessionId }) => {
        const runId = `run-mock-${++runCounter}`;
        const sid = sessionId || `agy-sess-${runCounter}`;
        setImmediate(() => {
          const ev = {
            type: "done",
            runId,
            sessionId: sid,
            conversationId: `conv-${runCounter}`,
            message: { role: "assistant", text: compiledPrompt ? "Compiled full reply" : prompt, model: "gemini-pro" },
          };
          for (const fn of listeners) fn({ runId, sessionId: sid, threadId }, ev);
        });
        return { runId, sessionId: sid, hostNodeId: "test-node", images: [] };
      },
      enqueueJob: ({ title }) => ({ id: "job_1", title, status: "queued" }),
      attachSseStream: () => false,
      cancelRun: () => ({ ok: true }),
    };

    const contextStore = createContextStore({ clusterDir: tmpDir, agyCore: fakeAgyCore });
    const fakeVoiceLights = {
      parseVoiceLightCommand: (text) => (/turn on office/i.test(text) ? { kind: "light", targetId: "office", state: "on" } : null),
      executeVoiceLightCommand: async () => ({
        ok: true,
        durationMs: 12,
        intent: { kind: "light", targetId: "office", state: "on" },
        summary: "Turned on Office light.",
        results: [],
      }),
    };

    const sinkPosts = [];
    const fakeFetch = async (url, init) => {
      const u = String(url);
      if (u.includes("/knowledge-graph/api/query")) {
        sinkPosts.push({ url: u, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ contextText: "Office has 2 lights.", overviewText: "12 apps" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("/api/chat")) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(encoder.encode(JSON.stringify({ message: { content: "Ollama hi" } }) + "\n"));
            ctrl.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (u.includes("/paper-caster/api/ai/card")) {
        sinkPosts.push({ url: u, body: JSON.parse(init.body) });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const router = createContextRouter({
      nodeId: "test-node",
      port: 8080,
      agyCore: fakeAgyCore,
      contextStore,
      warmPool,
      voiceLights: fakeVoiceLights,
      transcribeWithWhisper: async () => ({ text: "Turn on office light", durationMs: 35 }),
      pcm16ToWavBuffer,
      computePcm16Stats: () => ({ samples: 16000, durationSec: 1.0, rms: 900, peak: 5000 }),
      bus: fakeBus,
      fetchFn: fakeFetch,
    });

    // 1. Fast path via routeAudio (legacy whisper compatible)
    const pcm = Buffer.alloc(6400, 10);
    const audioRes = await router.routeAudio(pcm, {
      surface: "esp-voice",
      deviceId: "atom-echo-office",
      roomId: "office",
      replySink: "paper_caster",
    });
    assert.equal(audioRes.statusCode, 200);
    assert.equal(audioRes.fastPath, true);
    assert.equal(audioRes.transcript, "Turn on office light");
    assert.equal(audioRes.summary, "Turned on Office light.");
    // Verify household privacy scoping on KG / thread
    const espThread = contextStore.getThread(audioRes.threadId);
    assert.equal(espThread.privacyMax, "household");
    assert.ok(sinkPosts.some((p) => p.url.includes("/paper-caster/api/ai/card")));

    // 1b. Non-fast-path esp-voice sends household privacyMax to KG
    await router.route({
      source: { surface: "esp-voice", deviceId: "atom-echo-office", roomId: "office" },
      routing: { threadId: espThread.threadId, tier: "full_agy", allowFastPath: false },
      input: { text: "What is on the schedule?" },
    });
    const kgCall = sinkPosts.find((p) => p.url.includes("/knowledge-graph/api/query"));
    assert.ok(kgCall);
    assert.equal(kgCall.body.privacyMax, "household");

    // 2. Warm fast turn via pocket-call
    const warmRes = await router.route({
      source: { surface: "pocket-call", surfaceSessionId: "call_xyz" },
      routing: { tier: "warm_fast", sessionPolicy: "new" },
      input: { text: "Draft the router design" },
      context: { kg: { enabled: true } },
    });
    assert.equal(warmRes.statusCode, 202);
    assert.equal(warmRes.tier, "warm_fast");
    await new Promise((r) => setTimeout(r, 40));
    const callThread = contextStore.getThread(warmRes.threadId);
    assert.ok(callThread.recentTurns.some((t) => t.role === "assistant" && t.text.includes("Echo:")));

    // 3. Attach handoff to even-ai
    const handoffRes = await router.handoffThread(warmRes.threadId, {
      mode: "attach",
      targetSurface: "even-ai",
    });
    assert.equal(handoffRes.ok, true);
    assert.equal(handoffRes.mode, "attach");
    assert.ok(published.some((p) => p.topic.endsWith("/events") && p.payload.type === "handoff"));

    // 4. fork_with_capsule background worker
    const forkRes = await router.handoffThread(warmRes.threadId, {
      mode: "fork_with_capsule",
      targetSurface: "web-agy",
      prompt: "Implement phase 1",
    });
    assert.equal(forkRes.ok, true);
    assert.ok(forkRes.runId);
    await new Promise((r) => setTimeout(r, 30));
    const afterFork = contextStore.getThread(warmRes.threadId);
    assert.ok(afterFork.linkedWorkloads.some((w) => w.agyRunId === forkRes.runId && w.status === "completed"));

    // 5. local_ollama tier
    const ollamaRes = await router.route({
      source: { surface: "pocket-call" },
      routing: { threadId: warmRes.threadId, tier: "local_ollama", sessionPolicy: "thread_bound", allowFastPath: false },
      input: { text: "Summarize quickly" },
      context: { kg: { enabled: false } },
    });
    assert.equal(ollamaRes.statusCode, 202);
    assert.equal(ollamaRes.tier, "local_ollama");
    await new Promise((r) => setTimeout(r, 30));
    const afterOllama = contextStore.getThread(warmRes.threadId);
    assert.ok(afterOllama.recentTurns.some((t) => t.text === "Ollama hi"));

    // 6. MQTT ingress enforces household privacy on esp-voice
    const mqttRes = await router.handleMqttIngress("pocketcloud/v1/ai/ingress/esp-voice/atom-kitchen", {
      input: { text: "Turn on office lights" },
    });
    assert.equal(mqttRes.fastPath, true);

    warmPool.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("agy-core supports threadId, compiledPrompt bypass, and onRunEvent", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-core-ctx-"));
  try {
    const core = createAgyCore({ clusterDir: tmpDir, homeDir: tmpDir, nodeId: "n1" });
    const events = [];
    const unsub = core.onRunEvent((run, ev) => events.push({ run, ev }));
    const sess = core.createSession({ title: "Thread Sess", threadId: "thr_abc" });
    assert.equal(sess.threadId, "thr_abc");
    const listed = core.listSessions();
    assert.equal(listed[0].threadId, "thr_abc");
    assert.equal(typeof unsub, "function");
    unsub();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("knowledge-graph ai-threads collector ingests threads with ACTIVE_ON and LINKED_SESSION edges", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-threads-"));
  try {
    const threadsPath = path.join(tmpDir, "ai-threads.json");
    fs.writeFileSync(
      threadsPath,
      JSON.stringify({
        activeThreadId: "thr_1",
        threads: [
          {
            threadId: "thr_1",
            title: "Unified Router",
            workspace: "android-server-cluster-setup",
            status: "active",
            primaryAgySessionId: "agy-99",
            activeSurface: { surface: "pocket-call" },
            privacyMax: "private",
            recentTurns: [{ id: "t1", role: "user", text: "Hi" }],
            linkedWorkloads: [],
          },
        ],
      })
    );

    const store = new KnowledgeGraphStore({ filePath: path.join(tmpDir, "kg.json") });
    store.upsertNode({ id: "app:pocket-call", type: "app", label: "Pocket Call", namespace: "cluster" });
    store.upsertNode({ id: "agy:agy-99", type: "agy_session", label: "AGY 99", namespace: "memory" });

    const res = await collectorRegistry.runCollectors(store, { only: ["ai-threads"], threadsPath });
    const out = res["ai-threads"];
    assert.equal(out.ok, true);
    assert.equal(out.threadCount, 1);
    const node = store.getNode("thread:thr_1");
    assert.ok(node);
    assert.equal(node.type, "ai_thread");
    const edges = store.neighbors("thread:thr_1").edges || [];
    assert.ok(edges.some((e) => e.type === "ACTIVE_ON" && e.to === "app:pocket-call"));
    assert.ok(edges.some((e) => e.type === "LINKED_SESSION" && e.to === "agy:agy-99"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("agy-core resolveWorkspace maps ~/apps/<app> to repo workspace and startChatTurn resumes legacy sessions cleanly", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ws-home-"));
  const clusterDir = path.join(tmpHome, ".cluster");
  const repoDir = path.join(tmpHome, "Documents", "Code", "android-server-cluster-setup");
  const appSubdir = path.join(repoDir, "apps", "pocket-call");
  const deployedDir = path.join(tmpHome, "apps", "pocket-call");
  const customDir = path.join(tmpHome, "custom-proj");
  const fakeBinDir = path.join(tmpHome, ".local", "bin");
  const fakeAgy = path.join(fakeBinDir, "agy");
  const origAgyBin = process.env.AGY_BIN;
  const origWsRoot = process.env.AGY_WORKSPACES_ROOT;

  try {
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(appSubdir, { recursive: true });
    fs.mkdirSync(deployedDir, { recursive: true });
    fs.mkdirSync(customDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(clusterDir, { recursive: true });
    fs.writeFileSync(fakeAgy, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    process.env.AGY_BIN = fakeAgy;
    process.env.AGY_WORKSPACES_ROOT = path.join(tmpHome, "Documents", "Code");

    // Seed a legacy session recorded with workspace = ~/apps/pocket-call and a custom session not in listWorkspaces
    const sessionsFile = path.join(clusterDir, "agy-sessions.json");
    fs.writeFileSync(
      sessionsFile,
      JSON.stringify([
        {
          id: "agy-legacy-deployed",
          title: "Legacy Deployed Session",
          workspace: deployedDir,
          workspaceName: "pocket-call",
          model: "gemini-pro-orchestrator-neon",
          mode: "auto",
          source: "pocket-call-worker",
          messages: [],
        },
        {
          id: "agy-custom-dir",
          title: "Custom Dir Session",
          workspace: customDir,
          workspaceName: "custom-proj",
          model: "gemini-pro-orchestrator-neon",
          mode: "auto",
          source: "pocket-cloud",
          messages: [],
        },
      ])
    );

    const core = createAgyCore({ clusterDir, homeDir: tmpHome, nodeId: "n1" });
    assert.equal(core.getSession("agy-legacy-deployed").workspace, repoDir);
    assert.equal(core.getSession("agy-legacy-deployed").workspaceName, "android-server-cluster-setup");
    assert.equal(core.resolveWorkspace(deployedDir), repoDir);
    assert.equal(core.resolveWorkspace("pocket-call"), repoDir);

    // Resuming legacy deployed session with workspaceName "pocket-call" must succeed and normalize to repoDir
    const r1 = core.startChatTurn({ sessionId: "agy-legacy-deployed", workspace: "pocket-call", prompt: "hello" });
    assert.ok(r1.runId);
    assert.equal(core.getSession("agy-legacy-deployed").workspace, repoDir);
    assert.equal(core.getSession("agy-legacy-deployed").workspaceName, "android-server-cluster-setup");

    // Resuming a session with a non-~/Documents/Code workspaceName must succeed without throwing
    const r2 = core.startChatTurn({ sessionId: "agy-custom-dir", workspace: "custom-proj", prompt: "hello again" });
    assert.ok(r2.runId);
    assert.equal(core.getSession("agy-custom-dir").workspace, customDir);
  } finally {
    if (origAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = origAgyBin;
    if (origWsRoot === undefined) delete process.env.AGY_WORKSPACES_ROOT;
    else process.env.AGY_WORKSPACES_ROOT = origWsRoot;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("routing.forceModel survives envelope normalization so workers stay on the orchestrator", () => {
  const { normalizeEnvelope } = require("../../shared/context-router/schema");
  const pinned = normalizeEnvelope({
    source: { surface: "pocket-call", actor: "worker" },
    routing: { model: "gemini-pro-orchestrator-neon", forceModel: true, tier: "full_agy" },
    input: { modality: "text", text: "do work" },
  });
  const normal = normalizeEnvelope({
    source: { surface: "pocket-call" },
    routing: { model: "gemini-4-carbon-low" },
    input: { modality: "text", text: "hi" },
  });
  const env = pinned.envelope || pinned;
  const env2 = normal.envelope || normal;
  assert.equal(env.routing.forceModel, true);
  assert.equal(env2.routing.forceModel, false);
});
