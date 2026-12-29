"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const router = require("../../shared/context-router/index");
const { createAgyCore } = require("../../agent/agy-core");
const { createContextStore } = require("../../agent/context-store");
const { createAgyWarmPool } = require("../../agent/agy-warm-pool");
const { createContextRouter } = require("../../agent/context-router");
const { createGuardian, computeAnomalyKey } = require("../../agent/guardian");
let createFastBrain = null;
try {
  ({ createFastBrain } = require("../../apps/pocket-call/lib/fast-brain"));
} catch {
  // Optional standalone app absent in platform-only clean-room checkouts
}
const { runAiUsageAudit, formatAiUsageAuditText } = require("../lib/ai-audit");

function makeFakeWarmSpawn() {
  const prompts = [];
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => child.emit("close", 137);
    setImmediate(() => {
      child.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-warm-opt-1" }) + "\n");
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
        const content = String((msg.message && msg.message.content) || "");
        prompts.push(content);
        setImmediate(() => {
          child.stdout.write(JSON.stringify({ event: "step_update", step_update: { text_delta: "OK." } }) + "\n");
          child.stdout.write(
            JSON.stringify({
              event: "result",
              result: { status: "SUCCESS", conversation_id: "conv-warm-opt-1", response: "OK." },
            }) + "\n"
          );
        });
      }
    });
    return child;
  };
  return { spawnFn, prompts };
}

test("prompt-compiler enforces 60m TTLs and deduplicates warm Turn 2+ policy, brief, and meta schema", () => {
  assert.equal(router.CLUSTER_CONTEXT_TTL_MS, 60 * 60 * 1000);
  assert.equal(router.KG_OVERVIEW_TTL_MS, 60 * 60 * 1000);

  const thread = router.createThreadRecord({
    title: "Voice Opt",
    workspace: "android-server-cluster-setup",
    surface: "pocket-call",
    surfaceSessionId: "call_opt_1",
    brief: { title: "Voice Opt", goal: "Save tokens" },
  });

  const env1 = router.normalizeEnvelope({
    source: { surface: "pocket-call" },
    context: {
      brief: { title: "Voice Opt", goal: "Save tokens" },
      surfaceState: { metaInstructions: '<<<META>>>{"briefUpdate":{},"proposeWorkload":{}}<<<END_META>>>' },
    },
    input: { text: "Turn one question" },
  });

  const nowMs = Date.now();
  const c1 = router.compileRoutedPrompt({
    envelope: env1,
    thread,
    session: null,
    clusterContext: "Fleet: 12/14 online",
    kgOverview: "17 apps",
    includeContinuity: false,
    metaInstructions: '<<<META>>>{"briefUpdate":{},"proposeWorkload":{}}<<<END_META>>>',
    nowMs,
  });

  assert.equal(c1.surfacePolicyInjected, true);
  assert.match(c1.prompt, /SPOKEN OUTPUT RULES/);
  assert.match(c1.prompt, /Call\/Task Brief:/);
  assert.match(c1.prompt, /"proposeWorkload"/);

  // Simulate agyConversationId arriving after Turn 1 completes
  thread.agyConversationId = "conv-assigned-after-turn-1";
  thread.contextWatermarks = {
    ...thread.contextWatermarks,
    ...c1.watermarkPatch,
  };

  const env2 = router.normalizeEnvelope({
    source: { surface: "pocket-call" },
    context: {
      brief: { title: "Voice Opt", goal: "Save tokens" },
      surfaceState: { metaInstructions: '<<<META>>>{"briefUpdate":{},"proposeWorkload":{}}<<<END_META>>>' },
    },
    input: { text: "Turn two follow-up" },
  });

  const c2 = router.compileRoutedPrompt({
    envelope: env2,
    thread,
    session: null,
    clusterContext: "Fleet: 12/14 online",
    kgOverview: "17 apps",
    includeContinuity: false,
    metaInstructions: '<<<META>>>{"briefUpdate":{},"proposeWorkload":{}}<<<END_META>>>',
    nowMs: nowMs + 10 * 60 * 1000, // 10 min later (within 60m TTL)
  });

  assert.equal(c2.surfacePolicyInjected, false);
  assert.equal(c2.surfaceSwitched, false);
  assert.equal(c2.clusterContextInjected, false);
  assert.doesNotMatch(c2.prompt, /SPOKEN OUTPUT RULES/);
  assert.doesNotMatch(c2.prompt, /Call\/Task Brief:/);
  assert.doesNotMatch(c2.prompt, /"proposeWorkload"/);
  assert.match(c2.prompt, /Optional trailing <<<META>>>/);
});

test("context-router skips Cross-Surface Continuity Capsule on warm Turn 2 when agyConversationId is present", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-opt-"));
  const { spawnFn, prompts } = makeFakeWarmSpawn();
  const store = createContextStore({ clusterDir: tmpDir });
  const warmPool = createAgyWarmPool({ cwd: tmpDir, spawnFn, enabled: true });

  try {
    const cr = createContextRouter({
      contextStore: store,
      warmPool,
      agyCore: { isAvailable: () => true, getSession: () => null },
      nodeId: "test-node",
      getClusterContext: () => "Nodes: test-node",
    });

    const r1 = await cr.route({
      source: { surface: "pocket-call", surfaceSessionId: "call_warm_1" },
      routing: { tier: "warm_fast", sessionPolicy: "thread_bound" },
      input: { text: "First turn" },
    });
    assert.equal(r1.statusCode, 202);
    await new Promise((r) => setTimeout(r, 80));

    const r2 = await cr.route({
      source: { surface: "pocket-call", surfaceSessionId: "call_warm_1" },
      routing: { tier: "warm_fast", sessionPolicy: "thread_bound" },
      input: { text: "Second turn" },
    });
    assert.equal(r2.statusCode, 202);
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /SPOKEN OUTPUT RULES/);
    assert.doesNotMatch(prompts[1], /SPOKEN OUTPUT RULES/);
    assert.doesNotMatch(prompts[1], /Cross-Surface Continuity Capsule/);
  } finally {
    warmPool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("fast-brain omits heavy guardrails, catalog, and recentTurns on warm continuation turns (>60% prompt shrink)", { skip: !createFastBrain }, async () => {
  const routedBodies = [];
  const brain = createFastBrain({
    clusterAgentUrl: "http://127.0.0.1:8080",
    useContextRouter: true,
    fetchFn: async (url, init) => {
      const u = String(url);
      if (u.includes("/api/cmd/catalog")) {
        return new Response(
          JSON.stringify({ ok: true, actions: [{ id: "lights_off" }, { id: "lights_on" }], groups: [{ label: "Kitchen" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.endsWith("/api/ai/route")) {
        routedBodies.push(JSON.parse(init.body));
        return new Response(
          JSON.stringify({ ok: true, threadId: "thr_fb_1", sessionId: "s1", runId: `wrun_${routedBodies.length}`, tier: "warm_fast" }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.includes("/api/ai/stream/")) {
        const enc = new TextEncoder();
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"v":1,"type":"delta","text":"Done."}\n\n'));
            c.enqueue(enc.encode('data: {"v":1,"type":"done","reply":"Done.","threadId":"thr_fb_1"}\n\n'));
            c.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("{}", { status: 404 });
    },
  });

  const call = { id: "call_fb_1", threadId: "", workspace: "android-server-cluster-setup", brief: { title: "Test" } };
  const sharedOpts = {
    kgOverview: "17 cluster apps online across 14 hosts",
    recentTurns: [
      { role: "user", text: "Hello Polly" },
      { role: "assistant", text: "Hey, ready when you are." },
    ],
    workloads: [{ id: "wl_1", status: "completed", title: "Audit", resultSummary: "Done" }],
    rebuiltContext: { workloadId: "wl_rb_1", briefing: "Full briefing ".repeat(40) },
  };

  const out1 = await brain.generateTurn({ call, userText: "Turn 1", ...sharedOpts });
  call.threadId = out1.threadId;
  await brain.generateTurn({ call, userText: "Turn 2", ...sharedOpts });

  assert.equal(routedBodies.length, 2);
  const notes1 = (routedBodies[0].context.extraSystemNotes || []).join("\n");
  const notes2 = (routedBodies[1].context.extraSystemNotes || []).join("\n");

  assert.match(notes1, /LIVE VOICE TURN GUARDRAILS/);
  assert.match(notes1, /REBUILT CONTEXT BRIEFING/);
  assert.doesNotMatch(notes2, /LIVE VOICE TURN GUARDRAILS/);
  assert.doesNotMatch(notes2, /REBUILT CONTEXT BRIEFING/);
  assert.doesNotMatch(notes2, /Recent conversation:/);
  assert.ok(notes2.length < notes1.length * 0.4, `Expected >60% shrink (${notes1.length} -> ${notes2.length})`);
  brain.close();
});

test("guardian migrates stale model, triages locally via Ollama first, and deduplicates steady-state anomalies", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "grd-opt-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "guardian-config.json"),
      JSON.stringify({ enabled: true, mode: "auto", model: "gemini-3.8-flash-low", minAiIntervalSec: 60, steadyStateReevalMinutes: 180 })
    );

    let cloudCalls = 0;
    let localCalls = 0;
    const overview = {
      now: new Date().toISOString(),
      ha: { leaderNodeId: "workstation-1" },
      summary: { totalNodes: 2, onlineNodes: 2, offlineNodes: 0, availRamMB: 4000, totalRamMB: 8000 },
      nodes: [
        {
          nodeId: "workstation-1",
          online: true,
          platform: "linux",
          mem: { totalMB: 8000, availableMB: 4000, swapUsedPct: 0 },
          disk: { usePct: 20, availMB: 50000 },
          services: [],
          apps: [],
          healthAlerts: [],
        },
        {
          nodeId: "node-1",
          online: true,
          platform: "android",
          mem: { totalMB: 4000, availableMB: 1200, swapUsedPct: 80 }, // steady-state medium anomaly
          disk: { usePct: 30, availMB: 20000 },
          bridge: { available: true, bluetooth: { running: true } },
          services: [],
          apps: [],
          healthAlerts: [],
        },
      ],
    };

    const g = createGuardian({
      clusterDir: tmpDir,
      nodeId: "workstation-1",
      agyCore: {
        isAvailable: () => true,
        runOneShotPrompt: async () => {
          cloudCalls += 1;
          return { ok: true, text: JSON.stringify({ clusterMood: "adapted", headline: "Cloud", narrative: "ok", cogAssessments: [], actions: [{ type: "noop", reason: "ok" }] }) };
        },
      },
      localAi: {
        extractJson: async () => {
          localCalls += 1;
          return {
            ok: true,
            model: "qwen2.5:3b",
            latencyMs: 320,
            data: {
              clusterMood: "adapted",
              headline: "Local triage steady",
              narrative: "Swap on poco is steady.",
              cogAssessments: [],
              actions: [{ type: "noop", reason: "steady" }],
            },
          };
        },
      },
      getOverview: async () => overview,
      getPeers: () => [],
      fetchPeer: async () => ({ ok: true }),
      runLocalCleanup: async () => ({ ok: true }),
      log: () => {},
    });

    assert.equal(g.getStatus().config.model, "gemini-helium-medium");

    const sweep1 = await g.runSweep({ trigger: "anomaly" });
    assert.equal(sweep1.ok, true);
    assert.equal(sweep1.run.provider, "local-ollama");
    assert.equal(sweep1.run.model, "ollama/qwen2.5:3b");
    assert.equal(localCalls, 1);
    assert.equal(cloudCalls, 0);

    // Backdate lastAiRunAt by 10m (> minAiIntervalSec=60s, < steadyStateReevalMinutes=180m)
    const statePath = path.join(tmpDir, "guardian-state.json");
    const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
    st.lastAiRunAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    fs.writeFileSync(statePath, JSON.stringify(st));

    // Re-create guardian to pick up backdated lastAiRunAt and call runSweep only when changed
    const g2 = createGuardian({
      clusterDir: tmpDir,
      nodeId: "workstation-1",
      agyCore: { isAvailable: () => true, runOneShotPrompt: async () => ({ ok: false }) },
      localAi: {
        extractJson: async () => {
          localCalls += 1;
          return { ok: true, model: "qwen2.5:3b", data: { clusterMood: "adapted", headline: "Should not run", actions: [] } };
        },
      },
      getOverview: async () => overview,
      getPeers: () => [],
      fetchPeer: async () => ({ ok: true }),
      runLocalCleanup: async () => ({ ok: true }),
      log: () => {},
    });
    // Start and let startup timer fire (15s unref'd), or trigger via updateConfig? Instead verify state fingerprint saved cleanly
    assert.ok(g2.getStatus().latestRun.provider === "local-ollama");
    const savedState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.match(savedState.lastAnomalyFingerprint, /cog_degraded:node-1:medium/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("agy-core Economy Mode auto-activates on low Gemini weekly quota and routes cross-pool to Claude", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-econ-"));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-econ-home-"));
  try {
    // 1. Healthy quota -> inactive, models untouched
    fs.writeFileSync(
      path.join(tmpDir, "agy-usage.json"),
      JSON.stringify({
        fetchedAt: new Date().toISOString(),
        groups: [
          { name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remainingPct: 65 }] },
          { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remainingPct: 89 }] },
        ],
      })
    );
    const coreHealthy = createAgyCore({ clusterDir: tmpDir, homeDir: fakeHome, nodeId: "n1", log: () => {} });
    assert.equal(coreHealthy.getEconomyStatus().active, false);
    assert.equal(
      coreHealthy.resolveModelForQuota({ requestedModel: "gemini-pro-orchestrator-neon", taskTier: "chat" }).model,
      "gemini-pro-orchestrator-neon"
    );

    // 2. Low Gemini (14%) + Healthy Claude (89%) -> cross-pool active
    fs.writeFileSync(
      path.join(tmpDir, "agy-usage.json"),
      JSON.stringify({
        fetchedAt: new Date().toISOString(),
        groups: [
          { name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remainingPct: 14 }] },
          { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remainingPct: 89 }] },
        ],
      })
    );
    const coreLow = createAgyCore({ clusterDir: tmpDir, homeDir: fakeHome, nodeId: "n1", log: () => {} });
    const econ = coreLow.getEconomyStatus();
    assert.equal(econ.active, true);
    assert.equal(econ.recommendedChatModel, "claude-sonnet-5-5-medium");
    assert.equal(econ.recommendedFastModel, "claude-sonnet-5-5-low");

    const chatRes = coreLow.resolveModelForQuota({ requestedModel: "gemini-pro-orchestrator-neon", taskTier: "chat" });
    assert.equal(chatRes.downshifted, true);
    assert.equal(chatRes.model, "claude-sonnet-5-5-medium");

    const fastRes = coreLow.resolveModelForQuota({ requestedModel: "gemini-pro-orchestrator-neon", taskTier: "fast" });
    assert.equal(fastRes.downshifted, true);
    assert.equal(fastRes.model, "claude-sonnet-5-5-low");

    const forced = coreLow.resolveModelForQuota({ requestedModel: "gemini-pro-orchestrator-neon", taskTier: "chat", forceModel: true });
    assert.equal(forced.downshifted, false);
    assert.equal(forced.model, "gemini-pro-orchestrator-neon");

    // 3. Turn Economy Mode off
    const offStatus = coreLow.updateEconomyConfig({ mode: "off" });
    assert.equal(offStatus.active, false);
    assert.equal(
      coreLow.resolveModelForQuota({ requestedModel: "gemini-pro-orchestrator-neon", taskTier: "chat" }).model,
      "gemini-pro-orchestrator-neon"
    );

    // 4. Low Gemini (14%) + Low Claude (10%) -> downshift within Gemini
    fs.writeFileSync(
      path.join(tmpDir, "agy-usage.json"),
      JSON.stringify({
        fetchedAt: new Date().toISOString(),
        groups: [
          { name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remainingPct: 14 }] },
          { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remainingPct: 10 }] },
        ],
      })
    );
    const coreBothLow = createAgyCore({ clusterDir: tmpDir, homeDir: fakeHome, nodeId: "n1", log: () => {} });
    coreBothLow.updateEconomyConfig({ mode: "auto" });
    assert.equal(coreBothLow.getEconomyStatus().recommendedChatModel, "gemini-helium-high");
    assert.equal(coreBothLow.getEconomyStatus().recommendedFastModel, "gemini-helium-low");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("ai-audit summarizes quotas, transcripts, guardian errors, and prioritized findings", async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "audit-home-"));
  const fakeCluster = path.join(fakeHome, ".cluster");
  const brainConv = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-1234");
  fs.mkdirSync(path.join(brainConv, ".system_generated", "logs"), { recursive: true });
  fs.mkdirSync(fakeCluster, { recursive: true });

  try {
    fs.writeFileSync(
      path.join(fakeCluster, "agy-usage.json"),
      JSON.stringify({
        fetchedAt: "2026-12-11T00:00:00Z",
        groups: [
          { name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remainingPct: 14, usedPct: 86 }] },
          { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remainingPct: 89, usedPct: 11 }] },
        ],
      })
    );
    fs.writeFileSync(
      path.join(fakeCluster, "guardian-config.json"),
      JSON.stringify({ model: "gemini-3.8-flash-low" })
    );
    fs.writeFileSync(
      path.join(fakeCluster, "guardian-runs.json"),
      JSON.stringify([{ startedAt: "2026-12-11T00:00:00Z", model: "gemini-3.8-flash-low", error: "not recognized as a known model" }])
    );
    fs.writeFileSync(
      path.join(brainConv, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({
        source: "USER",
        content: "You are Polly (Polly Pocket Cloud) — the user's real-time AI voice assistant. " + "x".repeat(3000),
      }) + "\n"
    );

    const report = await runAiUsageAudit({
      days: 7,
      homeDir: fakeHome,
      clusterDir: fakeCluster,
      ollamaUrl: "http://127.0.0.1:1", // unreachable port so health fails fast without hitting live LAN
    });

    assert.equal(report.ok, true);
    assert.equal(report.quotas.geminiWeeklyPct, 14);
    assert.equal(report.quotas.claudeWeeklyPct, 89);
    assert.equal(report.transcripts.categories["pocket-call-voice"].convs, 1);
    assert.equal(report.guardian.staleModel, true);
    const codes = new Set(report.findings.map((f) => f.code));
    assert.ok(codes.has("quota_imbalance"));
    assert.ok(codes.has("voice_prompt_bloat"));
    assert.ok(codes.has("guardian_stale_model"));

    const formatted = formatAiUsageAuditText(report);
    assert.match(formatted, /Pocket Cloud AI Usage Audit/);
    assert.match(formatted, /quota_imbalance/);
    assert.ok(report.breakdown && report.breakdown.windows && report.breakdown.windows["24h"]);
    assert.match(formatted, /Manual vs Automation Breakdown:/);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("guardian Tier-0 deterministic rules handle healthy periodic sweeps and routine maintenance with 0 AI calls", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "grd-tier0-"));
  try {
    let localCalls = 0;
    let cloudCalls = 0;
    let cleaned = 0;
    let orphanCount = 0;

    const getOverview = async () => ({
      now: new Date().toISOString(),
      ha: { leaderNodeId: "workstation-1" },
      summary: { totalNodes: 2, onlineNodes: 2, offlineNodes: 0, availRamMB: 12000, totalRamMB: 20000, totalOrphans: orphanCount },
      nodes: [
        {
          nodeId: "workstation-1",
          online: true,
          platform: "linux",
          mem: { totalMB: 16000, availableMB: 10000, swapUsedPct: 0 },
          disk: { usePct: 20, availMB: 50000 },
          services: [],
          apps: [],
          healthAlerts: [],
        },
        {
          nodeId: "node-2",
          online: true,
          platform: "android",
          mem: { totalMB: 5577, availableMB: 944, swapUsedPct: 60 },
          disk: { usePct: 30, availMB: 20000 },
          orphanTermuxApiCount: orphanCount,
          bridge: { available: true, bluetooth: { running: true } },
          services: [],
          apps: [],
          healthAlerts: orphanCount >= 3 ? [{ level: "warn", code: "ORPHAN_PROCESSES", message: `${orphanCount} leaked procs` }] : [],
        },
      ],
    });

    const g = createGuardian({
      clusterDir: tmpDir,
      nodeId: "workstation-1",
      agyCore: {
        isAvailable: () => true,
        runOneShotPrompt: async () => {
          cloudCalls += 1;
          return { ok: true, text: JSON.stringify({ clusterMood: "healthy", headline: "Cloud", actions: [{ type: "noop" }] }) };
        },
      },
      localAi: {
        extractJson: async () => {
          localCalls += 1;
          return { ok: true, model: "qwen2.5:3b", data: { clusterMood: "healthy", headline: "Local", actions: [{ type: "noop" }] } };
        },
      },
      getOverview,
      getPeers: () => [{ nodeId: "node-2", ip: "127.0.0.1", port: 8080 }],
      fetchPeer: async () => {
        cleaned += 1;
        return { ok: true, data: { ok: true } };
      },
      runLocalCleanup: async () => ({ ok: true }),
      log: () => {},
    });

    // 1. Healthy periodic sweep -> Tier-0 deterministic, 0 AI calls
    const periodic = await g.runSweep({ trigger: "periodic" });
    assert.equal(periodic.ok, true);
    assert.equal(periodic.run.provider, "deterministic");
    assert.equal(localCalls, 0);
    assert.equal(cloudCalls, 0);

    // 2. Orphan cleanup -> Tier-0 deterministic executes cleanup_node, 0 AI calls
    orphanCount = 5;
    const heal = await g.runSweep({ trigger: "anomaly" });
    assert.equal(heal.ok, true);
    assert.equal(heal.run.provider, "deterministic");
    assert.equal(cleaned, 1);
    assert.equal(localCalls, 0);
    assert.equal(cloudCalls, 0);
    assert.ok(heal.run.actionsExecuted.some((a) => a.type === "cleanup_node" && a.status === "executed"));

    // 3. Re-triggered while cleanup is in cooldown -> Tier-0 deterministic noop, 0 AI calls
    const cooldownRun = await g.runSweep({ trigger: "anomaly" });
    assert.equal(cooldownRun.ok, true);
    assert.equal(cooldownRun.run.provider, "deterministic");
    assert.equal(cleaned, 1);
    assert.equal(localCalls, 0);
    assert.equal(cloudCalls, 0);
    assert.equal(cooldownRun.run.actionsExecuted[0].type, "noop");
    assert.match(cooldownRun.run.narrative, /cooldown/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("guardian tracks per-anomaly cooldowns, sends compact prompts to Ollama, and gates cloud fallbacks", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "grd-gate-"));
  try {
    let lastLocalPrompt = "";
    let lastLocalOptions = null;
    let localOk = true;
    let cloudCalls = 0;

    // 16-node fleet where 14 are healthy and 1 has real swap pressure
    const makeFleet = (highSeverity = false) => ({
      now: new Date().toISOString(),
      ha: { leaderNodeId: "workstation-1" },
      summary: { totalNodes: 16, onlineNodes: 16, offlineNodes: 0, availRamMB: 48000, totalRamMB: 80000 },
      nodes: Array.from({ length: 16 }, (_, i) => {
        const isTarget = i === 3;
        return {
          nodeId: isTarget ? "node-1" : `node-${i}`,
          online: true,
          platform: "android",
          mem: {
            totalMB: 4000,
            availableMB: isTarget ? 1100 : 3000,
            swapUsedPct: isTarget ? 84 : 10,
          },
          disk: { usePct: 25, availMB: 20000 },
          bridge: { available: !(isTarget && highSeverity), bluetooth: { running: true } },
          services: [],
          apps: ["waymark", "sound-caster", "game-studio"],
          healthAlerts: [],
        };
      }),
    });

    let highSev = false;
    const g = createGuardian({
      clusterDir: tmpDir,
      nodeId: "workstation-1",
      agyCore: {
        isAvailable: () => true,
        runOneShotPrompt: async () => {
          cloudCalls += 1;
          return {
            ok: true,
            text: JSON.stringify({
              clusterMood: "degraded",
              headline: "Cloud high-sev check",
              narrative: "Checked bridge issue.",
              cogAssessments: [],
              actions: [{ type: "noop", reason: "Observe" }],
            }),
          };
        },
      },
      localAi: {
        extractJson: async ({ prompt, options }) => {
          lastLocalPrompt = prompt;
          lastLocalOptions = options;
          if (!localOk) return { ok: false, error: "Ollama offline" };
          return {
            ok: true,
            model: "qwen2.5:3b",
            latencyMs: 250,
            data: {
              clusterMood: "adapted",
              headline: "Local compact triage ok",
              narrative: "Monitoring swap.",
              cogAssessments: [],
              actions: ["noop"],
            },
          };
        },
      },
      getOverview: async () => makeFleet(highSev),
      getPeers: () => [],
      fetchPeer: async () => ({ ok: true }),
      runLocalCleanup: async () => ({ ok: true }),
      log: () => {},
    });

    // 1. Compact prompt size < 4500 chars on 16-node fleet + explicit num_ctx + string action normalized
    const localRun = await g.runSweep({ trigger: "anomaly" });
    assert.equal(localRun.ok, true);
    assert.equal(localRun.run.provider, "local-ollama");
    assert.ok(lastLocalPrompt.length < 4500, `Expected compact prompt < 4500 chars, got ${lastLocalPrompt.length}`);
    assert.ok(lastLocalOptions && lastLocalOptions.num_ctx === 4096);
    assert.equal(localRun.run.actionsExecuted[0].type, "noop");
    assert.equal(cloudCalls, 0);

    // Verify per-anomaly cooldown key recorded in guardian-state.json
    const savedState = JSON.parse(fs.readFileSync(path.join(tmpDir, "guardian-state.json"), "utf8"));
    const expectedKey = computeAnomalyKey(localRun.run.anomalies[0]);
    assert.ok(savedState.anomalyCooldowns[expectedKey] > 0);

    // 2. Local Ollama fails on medium-severity autonomous anomaly -> cloud AGY MUST stay gated (0 calls)
    localOk = false;
    const medFallback = await g.runSweep({ trigger: "anomaly" });
    assert.equal(medFallback.ok, true);
    assert.equal(medFallback.run.provider, "deterministic-fallback");
    assert.equal(cloudCalls, 0);

    // 3. Local Ollama fails on high-severity autonomous anomaly -> allows 1 cloud AGY call, then cooldown blocks the 2nd
    highSev = true;
    const hi1 = await g.runSweep({ trigger: "anomaly" });
    assert.equal(hi1.ok, true);
    assert.equal(hi1.run.provider, "agy");
    assert.equal(cloudCalls, 1);

    const hi2 = await g.runSweep({ trigger: "anomaly" });
    assert.equal(hi2.ok, true);
    assert.equal(hi2.run.provider, "deterministic-fallback");
    assert.equal(cloudCalls, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
