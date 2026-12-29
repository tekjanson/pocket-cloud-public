"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  inferModelPool,
  classifyTranscriptPrompt,
  classifyUsageSource,
  createUsageBreakdownTracker,
  computeUsageBreakdown,
} = require("../usage-breakdown");

function writeTranscript(brainDir, convId, events, mtimeMs) {
  const dir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(fp, events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  if (mtimeMs) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(fp, dt, dt);
  }
  return fp;
}

test("inferModelPool routes Gemini, Claude/GPT, and other models", () => {
  assert.equal(inferModelPool("gemini-pro-orchestrator-neon"), "gemini");
  assert.equal(inferModelPool("gemini-4-hydrogen-tiered-high"), "gemini");
  assert.equal(inferModelPool("claude-opus-5-5-high"), "claude");
  assert.equal(inferModelPool("sonnet"), "claude");
  assert.equal(inferModelPool("gpt-5"), "claude");
  assert.equal(inferModelPool("codex-mini"), "claude");
  assert.equal(inferModelPool(""), "other");
  assert.equal(inferModelPool("local-llama"), "other");
});

test("classifyUsageSource separates manual and automation sources accurately", () => {
  // Explicit manual sources
  assert.equal(classifyUsageSource({ source: "pocket-cloud-ui" }).bucket, "manual");
  assert.equal(classifyUsageSource({ source: "pocket-call-voice" }).bucket, "manual");
  assert.equal(classifyUsageSource({ source: "pocket-call-worker" }).bucket, "manual");
  assert.equal(classifyUsageSource({ source: "even-ai" }).bucket, "manual");
  assert.equal(classifyUsageSource({ source: "riddles-diary" }).bucket, "manual");
  assert.equal(classifyUsageSource({ source: "cad-studio" }).bucket, "manual");
  assert.equal(classifyUsageSource({ source: "direct-cli" }).bucket, "manual");

  // Explicit automation sources
  assert.equal(classifyUsageSource({ source: "guardian" }).bucket, "automation");
  const asSrc = classifyUsageSource({ source: "agent-studio:slop-channel-overseer" });
  assert.equal(asSrc.bucket, "automation");
  assert.equal(asSrc.key, "agent-studio:slop-channel-overseer");
  assert.match(asSrc.label, /Slop Channel Overseer/);
  assert.equal(classifyUsageSource({ source: "video-token-burner" }).bucket, "automation");
  assert.equal(classifyUsageSource({ source: "video-studio-daily" }).bucket, "automation");
  assert.equal(classifyUsageSource({ source: "video-studio-daily-paired" }).bucket, "automation");
  assert.equal(classifyUsageSource({ source: "user-twin" }).bucket, "automation");
  assert.equal(classifyUsageSource({ source: "kg-curate" }).bucket, "automation");
  assert.equal(classifyUsageSource({ source: "mqtt-profiler" }).bucket, "automation");
  assert.equal(classifyUsageSource({ source: "ai-eval-judge" }).bucket, "automation");
  assert.equal(classifyUsageSource({ source: "even-ai:bg" }).bucket, "automation");
  assert.equal(classifyUsageSource({ source: "cron:nightly-sync" }).bucket, "automation");

  // Prompt fallbacks
  assert.equal(
    classifyUsageSource({ firstPrompt: "You are the calibrated User Twin predictor for a pragmatic builder" }).key,
    "user-twin"
  );
  // PreInvocation <user-twin-brief> hook injected after </USER_REQUEST> must NOT misclassify other prompts
  assert.equal(
    classifyUsageSource({ firstPrompt: "Pocket Cloud Guardian sweep cogAssessments <user-twin-brief>" }).key,
    "guardian"
  );
  assert.equal(
    classifyUsageSource({ firstPrompt: "You are @slopaioftheday, an active YouTuber" }).key,
    "video-studio-auto"
  );
  assert.equal(
    classifyUsageSource({ firstPrompt: "SECURITY POLICY — UNTRUSTED EXTERNAL DATA:\nCheck status" }).key,
    "agent-studio"
  );
  assert.equal(
    classifyUsageSource({ firstPrompt: "Help me refactor server.js" }).key,
    "direct-cli"
  );
  assert.equal(classifyUsageSource({}).key, "subagent-other");
  assert.equal(classifyTranscriptPrompt("Tom Riddle's Diary note"), "riddles-diary");
});

test("computeUsageBreakdown handles windowing, subagent parent attribution, pools, and session fallback without double counting", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "usage-bd-"));
  const fakeCluster = path.join(fakeHome, ".cluster");
  const brainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
  fs.mkdirSync(fakeCluster, { recursive: true });

  try {
    const nowMs = Date.parse("2026-12-21T18:00:00.000Z");
    const h = 3600 * 1000;

    // 1. Manual parent conversation with events in both 5h and 2d ago
    const manParentId = "11111111-1111-1111-1111-111111111111";
    writeTranscript(
      brainDir,
      manParentId,
      [
        { type: "USER_INPUT", source: "USER", content: "Build a feature" },
        {
          type: "PLANNER_RESPONSE",
          created_at: new Date(nowMs - 2 * h).toISOString(),
          model: "gemini-pro-orchestrator-neon",
          input_tokens: 600,
          output_tokens: 400,
          cache_read_tokens: 100,
        },
        {
          type: "PLANNER_RESPONSE",
          created_at: new Date(nowMs - 48 * h).toISOString(),
          model: "gemini-pro-orchestrator-neon",
          input_tokens: 1000,
          output_tokens: 1000,
          cache_read_tokens: 0,
        },
      ],
      nowMs - 2 * h
    );

    // 2. Subagent spawned by manParentId -> should inherit manual pocket-cloud-ui
    const manChildId = "22222222-2222-2222-2222-222222222222";
    writeTranscript(
      brainDir,
      manChildId,
      [
        {
          type: "SYSTEM_MESSAGE",
          source: "SYSTEM",
          content: `[Message] timestamp=2026-12-21T16:30:00Z sender=${manParentId} content=Do research`,
        },
        {
          type: "PLANNER_RESPONSE",
          created_at: new Date(nowMs - 1.5 * h).toISOString(),
          model: "gemini-4-hydrogen-tiered-high",
          input_tokens: 300,
          output_tokens: 200,
        },
      ],
      nowMs - 1.5 * h
    );

    // 3. Automation conversation (guardian) inside 24h but outside 5h, using Claude
    const autoId = "33333333-3333-3333-3333-333333333333";
    writeTranscript(
      brainDir,
      autoId,
      [
        { type: "USER_INPUT", source: "USER", content: "Pocket Cloud Guardian anomaly sweep cogAssessments" },
        {
          type: "PLANNER_RESPONSE",
          created_at: new Date(nowMs - 10 * h).toISOString(),
          model: "claude-opus-5-5-high",
          input_tokens: 1500,
          output_tokens: 500,
        },
      ],
      nowMs - 10 * h
    );

    // 4. Cycle-safe orphan subagents referencing each other -> fallback to subagent-other (automation)
    const cycA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const cycB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    writeTranscript(
      brainDir,
      cycA,
      [
        { type: "SYSTEM_MESSAGE", source: "SYSTEM", content: `sender=${cycB} ping` },
        { type: "PLANNER_RESPONSE", created_at: new Date(nowMs - 1 * h).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 250, output_tokens: 250 },
      ],
      nowMs - 1 * h
    );
    writeTranscript(
      brainDir,
      cycB,
      [{ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: `sender=${cycA} pong` }],
      nowMs - 1 * h
    );

    // Sessions: one duplicates manParentId (must NOT double count!), one is Claude-only without brain transcript
    const sessions = [
      {
        id: "s1",
        conversationId: manParentId,
        source: "pocket-cloud-ui",
        title: "UI Chat",
        messages: [
          {
            role: "assistant",
            model: "gemini-pro-orchestrator-neon",
            createdAt: new Date(nowMs - 2 * h).toISOString(),
            usage: { input_tokens: 99999, output_tokens: 99999 },
          },
        ],
      },
      {
        id: "s2",
        conversationId: "claude-only-conv",
        source: "agent-studio:daily-brief",
        title: "Daily Brief",
        messages: [
          {
            role: "assistant",
            model: "claude-sonnet-4",
            createdAt: new Date(nowMs - 3 * h).toISOString(),
            usage: { input_tokens: 200, output_tokens: 300 },
          },
        ],
      },
    ];

    const bd = computeUsageBreakdown({ homeDir: fakeHome, clusterDir: fakeCluster, sessions, nowMs });

    // 5h: manual = 1000 (parent) + 500 (child) = 1500; auto = 500 (cycA) + 500 (s2) = 1000; total = 2500
    const w5 = bd.windows["5h"];
    assert.equal(w5.total.tokens, 2500);
    assert.equal(w5.manual.tokens, 1500);
    assert.equal(w5.automation.tokens, 1000);
    assert.equal(w5.manual.sharePct, 60);
    assert.equal(w5.automation.sharePct, 40);
    assert.equal(w5.pools.gemini.manualTokens, 1500);
    assert.equal(w5.pools.gemini.automationTokens, 500);
    assert.equal(w5.pools.claude.automationTokens, 500);

    // 24h: adds autoId (2000 claude) -> manual = 1500, auto = 3000, total = 4500
    const w24 = bd.windows["24h"];
    assert.equal(w24.total.tokens, 4500);
    assert.equal(w24.manual.tokens, 1500);
    assert.equal(w24.automation.tokens, 3000);
    assert.equal(w24.pools.claude.totalTokens, 2500);
    assert.equal(w24.pools.claude.automationPct, 100);

    // 7d: adds 48h event from manParentId (2000 gemini) -> manual = 3500, auto = 3000, total = 6500
    const w7 = bd.windows["7d"];
    assert.equal(w7.total.tokens, 6500);
    assert.equal(w7.manual.tokens, 3500);
    assert.equal(w7.automation.tokens, 3000);

    // Child inherited parent's pocket-cloud-ui label
    const uiSrc = w5.sources.find((s) => s.key === "pocket-cloud-ui");
    assert.ok(uiSrc);
    assert.equal(uiSrc.tokens, 1500);
    assert.equal(uiSrc.conversations, 2);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("createUsageBreakdownTracker caches results and picks up transcript updates", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "usage-cache-"));
  const fakeCluster = path.join(fakeHome, ".cluster");
  const brainDir = path.join(fakeHome, ".gemini", "antigravity-cli", "brain");
  fs.mkdirSync(fakeCluster, { recursive: true });

  try {
    const nowMs = Date.now();
    const convId = "44444444-4444-4444-4444-444444444444";
    writeTranscript(
      brainDir,
      convId,
      [
        { type: "USER_INPUT", source: "USER", content: "Test cache" },
        { type: "PLANNER_RESPONSE", created_at: new Date(nowMs - 60000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 100, output_tokens: 50 },
      ],
      nowMs - 60000
    );

    const tracker = createUsageBreakdownTracker({ homeDir: fakeHome, clusterDir: fakeCluster, cacheTtlMs: 60000 });
    const first = tracker.getBreakdown({ nowMs });
    assert.equal(first.windows["5h"].total.tokens, 150);

    // Update transcript on disk with new size & mtime
    writeTranscript(
      brainDir,
      convId,
      [
        { type: "USER_INPUT", source: "USER", content: "Test cache" },
        { type: "PLANNER_RESPONSE", created_at: new Date(nowMs - 60000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 100, output_tokens: 50 },
        { type: "PLANNER_RESPONSE", created_at: new Date(nowMs - 10000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 400, output_tokens: 200 },
      ],
      nowMs - 10000
    );

    // Still returns cached result before force/invalidate
    const cached = tracker.getBreakdown({ nowMs: nowMs + 1000 });
    assert.equal(cached.windows["5h"].total.tokens, 150);

    // Force refresh picks up the new event
    const fresh = tracker.getBreakdown({ force: true, nowMs: nowMs + 2000 });
    assert.equal(fresh.windows["5h"].total.tokens, 750);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
