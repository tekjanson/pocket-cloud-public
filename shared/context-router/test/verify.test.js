"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const router = require("../index");

test("normalizeEnvelope applies surface profile defaults and household privacy for shared ESP/room inputs", () => {
  const callEnv = router.normalizeEnvelope({
    source: { surface: "pocket-call", deviceId: "iphone-pwa", surfaceSessionId: "call_1" },
    input: { text: "Check the build status" },
  });
  assert.equal(callEnv.v, 1);
  assert.equal(callEnv.routing.collisionPolicy, "barge_in");
  assert.equal(callEnv.routing.tier, "warm_fast");
  assert.equal(callEnv.routing.sessionPolicy, "thread_bound");
  assert.equal(callEnv.outputContract.format, "spoken_tts");
  assert.equal(callEnv.outputContract.allowMetaBlock, true);
  assert.equal(callEnv.context.kg.privacyMax, "private");

  const espEnv = router.normalizeEnvelope({
    source: { surface: "esp-voice", deviceId: "atom-echo-office", roomId: "office" },
    input: { text: "Turn on office lamp" },
  });
  assert.equal(espEnv.context.kg.privacyMax, "household");
  assert.equal(espEnv.outputContract.format, "spoken_tts");
  assert.equal(espEnv.outputContract.maxSentences, 2);

  const explicitPrivateEsp = router.normalizeEnvelope({
    source: { surface: "esp-voice", deviceId: "atom-echo-office", roomId: "office" },
    context: { kg: { privacyMax: "private" } },
    input: { text: "Check private thread" },
  });
  assert.equal(explicitPrivateEsp.context.kg.privacyMax, "private");
});

test("compileRoutedPrompt deduplicates watermarks and emits compact surface-switch delta", () => {
  const thread = router.createThreadRecord({
    title: "Router Design",
    workspace: "android-server-cluster-setup",
    surface: "pocket-call",
    surfaceSessionId: "call_abc",
    primaryAgySessionId: "agy-1",
    brief: { goal: "Unify context passing", constraints: ["zero-dep"] },
    rollingSummary: "Discussed schema and HTTP endpoints.",
    recentTurns: [
      { id: "t1", role: "user", text: "Let's unify context routing.", surface: "pocket-call" },
      { id: "t2", role: "assistant", text: "Anchored in cluster-agent.", surface: "pocket-call" },
    ],
  });

  const env1 = router.normalizeEnvelope({
    source: { surface: "pocket-call" },
    input: { text: "What about ESP devices?" },
  });
  const nowMs = Date.now();
  const c1 = router.compileRoutedPrompt({
    envelope: env1,
    thread,
    session: { id: "agy-1" },
    clusterContext: "Nodes: workstation-1",
    kgOverview: "12 apps",
    includeContinuity: true,
    nowMs,
  });
  assert.equal(c1.surfacePolicyInjected, true);
  assert.equal(c1.surfaceSwitched, false);
  assert.equal(c1.continuityInjected, true);
  assert.equal(c1.clusterContextInjected, true);
  assert.match(c1.prompt, /You are Polly \(Polly Pocket Cloud\)/);
  assert.match(c1.prompt, /SPOKEN OUTPUT RULES/);
  assert.match(c1.prompt, /Cross-Surface Continuity Capsule/);

  thread.contextWatermarks = {
    ...thread.contextWatermarks,
    ...c1.watermarkPatch,
  };

  const env2 = router.normalizeEnvelope({
    source: { surface: "even-ai" },
    input: { text: "Show that on my glasses" },
  });
  const c2 = router.compileRoutedPrompt({
    envelope: env2,
    thread,
    session: { id: "agy-1" },
    clusterContext: "Nodes: workstation-1",
    kgOverview: "12 apps",
    includeContinuity: false,
    nowMs: nowMs + 1000,
  });
  assert.equal(c2.surfacePolicyInjected, false);
  assert.equal(c2.surfaceSwitched, true);
  assert.equal(c2.clusterContextInjected, false);
  assert.equal(c2.continuityInjected, false);
  assert.match(c2.prompt, /\[Surface handoff: pocket-call -> even-ai; format: glasses_plain/);
  assert.doesNotMatch(c2.prompt, /SPOKEN OUTPUT RULES/);
});

test("buildHandoffCapsule truncates cleanly within maxChars", () => {
  const turns = [];
  for (let i = 0; i < 12; i += 1) {
    turns.push({ id: `t_${i}`, role: i % 2 === 0 ? "user" : "assistant", text: "A".repeat(300), surface: "pocket-call" });
  }
  const thread = router.createThreadRecord({
    title: "Long Call",
    rollingSummary: "B".repeat(400),
    recentTurns: turns,
    linkedWorkloads: [{ id: "wl_1", title: "Plan", status: "completed", resultSummary: "Done cleanly" }],
  });
  const cap = router.buildHandoffCapsule(thread, { maxTurns: 6, maxChars: 600, memories: ["Remember zero-dep"] });
  assert.ok(cap.length <= 600);
  assert.match(cap, /Brief: title=Long Call/);
});

test("formatOutputForSurface cleans markdown for spoken_tts, glasses_plain, glasses_hud, and epaper_card", () => {
  const raw = "## Status\n**All good** in `cluster-agent`!\n* First item\n* Second item\n\nThird sentence here. Fourth sentence here.";
  const tts = router.formatOutputForSurface(raw, "spoken_tts", { maxSentences: 2 });
  assert.doesNotMatch(tts, /\*\*|`|##/);
  assert.ok(tts.length > 0);

  const glasses = router.formatOutputForSurface(raw, "glasses_plain");
  assert.doesNotMatch(glasses, /\*\*|`|##/);
  assert.match(glasses, /- First item/);

  const hud = router.formatOutputForSurface(raw, "glasses_hud", { maxLines: 3 });
  assert.ok(hud.split("\n").length <= 3);

  const epaper = router.formatOutputForSurface(raw, "epaper_card", { maxChars: 120 });
  assert.ok(epaper.length <= 120);
});

test("createContextRouterClient sends envelope and parses RouterEvent SSE stream", async () => {
  const calls = [];
  const sseChunks = [
    'data: {"v":1,"type":"route_resolved","threadId":"thr_1","runId":"run_1"}\n\n',
    'data: {"v":1,"type":"delta","text":"Hello "}\n\n',
    'data: {"v":1,"type":"delta","text":"world."}\n\n',
    'data: {"v":1,"type":"done","reply":"Hello world."}\n\n',
  ];

  const client = router.createContextRouterClient({
    clusterAgentUrl: "http://127.0.0.1:8080",
    surface: "pocket-call",
    deviceId: "iphone-1",
    token: "tok123",
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/api/ai/route")) {
        return new Response(
          JSON.stringify({ ok: true, threadId: "thr_1", sessionId: "agy-1", runId: "run_1", tier: "warm_fast" }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/api/ai/stream/run_1")) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            for (const c of sseChunks) controller.enqueue(encoder.encode(c));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("{}", { status: 404 });
    },
  });

  const routeRes = await client.route({ input: { text: "Hi" } });
  assert.equal(routeRes.threadId, "thr_1");
  assert.equal(calls[0].init.headers["X-Cluster-Token"], "tok123");
  const sentBody = JSON.parse(calls[0].init.body);
  assert.equal(sentBody.source.surface, "pocket-call");

  const deltas = [];
  const streamRes = await client.streamRun("run_1", { onDelta: (d) => deltas.push(d) });
  assert.equal(streamRes.ok, true);
  assert.equal(streamRes.text, "Hello world.");
  assert.deepEqual(deltas, ["Hello ", "world."]);
});
