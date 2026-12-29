"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const twin = require("../index");

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "user-twin-test-"));
}

test("miner unwraps wrappers, skips automated prompts, and classifies domain & reactions", () => {
  const wrapped = `<USER_REQUEST>
[Background context — Pocket Cloud cluster reference.
Repo: /tmp/repo
End background context]

The problem with this is it won’t 3-D print well it needs to be broken up
</USER_REQUEST>`;
  assert.equal(twin.unwrapUserText(wrapped), "The problem with this is it won’t 3-D print well it needs to be broken up");

  const g2 = "[Even Realities G2 — reply concisely in plain text]\nWhat is the temperature?";
  assert.equal(twin.unwrapUserText(g2), "What is the temperature?");

  assert.equal(twin.classifyDomain("Split the 3D print collar into support-free parts with pegs"), "cad");
  assert.equal(twin.classifyDomain("Video voice over looks good but lacks movement"), "video");
  assert.equal(twin.classifyDomain("Fix mobile keyboard snap in the app drawer CSS"), "ui");

  const push = twin.classifyReaction("The problem with this is it won't 3-D print well it needs to be broken up and included in the skills");
  assert.equal(push.isPushback, true);
  assert.ok(push.pushbackSignals.includes("dfm_printability"));
  assert.ok(push.pushbackSignals.includes("enshrine_in_skills"));

  const ok = twin.classifyReaction("Way better, ship it to YouTube!");
  assert.equal(ok.isPushback, false);
  assert.equal(ok.reactionClass, "approve_ship");
});

test("miner extracts multi-turn pairs from brain transcripts and skips automated worker sessions", () => {
  const tmp = makeTmpDir();
  try {
    const brainDir = path.join(tmp, "brain");
    const humanSess = path.join(brainDir, "sess-human-1", ".system_generated", "logs");
    const autoSess = path.join(brainDir, "sess-auto-1", ".system_generated", "logs");
    fs.mkdirSync(humanSess, { recursive: true });
    fs.mkdirSync(autoSess, { recursive: true });

    const humanLines = [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-01T10:00:00Z", content: "<USER_REQUEST>\nBuild a 3D mount for the HMD phone\n</USER_REQUEST>" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-01T10:00:10Z", content: "I generated a single-piece STL mesh for the mount." }),
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-01T10:01:00Z", content: "<USER_REQUEST>\nThe problem with this is it won't 3-D print well it needs to be broken up\n</USER_REQUEST>" }),
    ];
    fs.writeFileSync(path.join(humanSess, "transcript.jsonl"), humanLines.join("\n") + "\n", "utf8");

    const autoLines = [
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-01T10:00:00Z", content: "You are an asynchronous Pocket Call background engineering worker" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-12-01T10:00:10Z", content: "Done." }),
      JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-01T10:01:00Z", content: "Next step" }),
    ];
    fs.writeFileSync(path.join(autoSess, "transcript.jsonl"), autoLines.join("\n") + "\n", "utf8");

    const res = twin.mineAllSessions({
      brainDir,
      agySessionsPath: path.join(tmp, "missing.json"),
      callsDbPath: path.join(tmp, "missing.db"),
      callFeedbackPath: path.join(tmp, "missing.jsonl"),
      diaryDbPath: path.join(tmp, "missing-diary.db"),
    });

    assert.equal(res.pairs.length, 1);
    assert.equal(res.pairs[0].domain, "cad");
    assert.equal(res.pairs[0].isPushback, true);
    assert.equal(res.sources.brain.skippedAutomated, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("store enforces chronological maxTimestamp isolation and computes similarity retrieval", () => {
  const tmp = makeTmpDir();
  try {
    const { db } = twin.openStore(tmp);
    const p1 = twin.buildPairRecord({
      sessionId: "s1",
      surface: "agy_cli",
      timestamp: "2026-12-01T10:00:00Z",
      turnIndex: 1,
      userRequest: "Design a 3D printed box for the power strip",
      assistantDraft: "Created a single monolithic box model.",
      actualUserReply: "This won't 3-D print well, split it into pieces with pegs.",
    });
    const p2 = twin.buildPairRecord({
      sessionId: "s2",
      surface: "agy_cli",
      timestamp: "2026-12-10T10:00:00Z",
      turnIndex: 1,
      userRequest: "Design a 3D printed collar mount",
      assistantDraft: "Printed monolithic collar.",
      actualUserReply: "The collar port is too small.",
    });
    twin.upsertInteractions(db, [p1, p2]);

    const onlyPast = twin.retrieveSimilar(db, {
      queryText: "3D printed box collar",
      domain: "cad",
      maxTimestamp: "2026-12-05T00:00:00Z",
    });
    assert.equal(onlyPast.length, 1);
    assert.equal(onlyPast[0].pairId, p1.pairId);

    const excludingS1 = twin.retrieveSimilar(db, {
      queryText: "3D printed",
      excludeSessionId: "s1",
    });
    assert.equal(excludingS1.length, 1);
    assert.equal(excludingS1[0].pairId, p2.pairId);
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("playbook distillation, LoRA export, predictor, and chronological evaluator", async () => {
  const tmp = makeTmpDir();
  try {
    const { db } = twin.openStore(tmp);
    const seed = [
      ["s1", "2026-12-01T10:00:00Z", "Design a 3D printed power strip box", "Here is one solid STL block.", "The problem is it won't 3-D print well, split it up."],
      ["s2", "2026-12-02T10:00:00Z", "Render promo video for cluster", "Added moving dots over static slides.", "Magic dust tricks the test, add real visual movement."],
      ["s3", "2026-12-03T10:00:00Z", "Fix Zigbee service going offline", "Restarted the process manually.", "Fix it permanently with a watchdog, not a band-aid."],
      ["s4", "2026-12-04T10:00:00Z", "Check cluster health", "All 14 nodes online and verified.", "Looks great, ship it."],
      ["s5", "2026-12-05T10:00:00Z", "Design a 3D printed battery bracket", "Built single solid STL mesh.", "Split it so it prints cleanly without supports."],
      ["s6", "2026-12-06T10:00:00Z", "Update Pocket Call summary", "Deployed and verified live on port 4400.", "Way better, love it."],
    ].map((x, idx) =>
      twin.buildPairRecord({
        sessionId: x[0],
        surface: "agy_cli",
        timestamp: x[1],
        turnIndex: idx + 1,
        userRequest: x[2],
        assistantDraft: x[3],
        actualUserReply: x[4],
      })
    );
    twin.upsertInteractions(db, seed);

    const rev = twin.generateSessionReview(db, { dataDir: tmp });
    assert.equal(rev.stats.totalPairs, 6);
    assert.ok(fs.existsSync(path.join(tmp, "session-review.md")));

    const pb = await twin.distillPlaybook(db, { dataDir: tmp, localAi: null });
    assert.ok(pb.playbook.domains.cad);
    assert.ok(fs.existsSync(path.join(tmp, "playbook.json")));

    const loraOut = path.join(tmp, "lora-train.jsonl");
    const lora = twin.exportLoraDataset(db, loraOut);
    assert.equal(lora.count, 6);

    // Mock localAi to verify local prediction normalization
    const mockLocalAi = {
      embed: async () => ({ ok: true, vector: [0.1, 0.2, 0.3] }),
      extractJson: async () => ({
        ok: true,
        data: {
          reaction: "pushback_quality",
          isPushback: true,
          needsRevision: true,
          confidence: 0.89,
          predictedUserReply: "Break this CAD box into support-free printable parts.",
          blindSpots: ["Single monolithic STL"],
          suggestedFixes: ["Use print_kit to split into pegs and sockets"],
        },
      }),
    };

    const pred = await twin.predictResponse({
      userRequest: "Design a 3D printed enclosure",
      assistantDraft: "Exported a single STL block.",
      db,
      playbook: pb.playbook,
      localAi: mockLocalAi,
      backend: "local",
    });
    assert.equal(pred.backend, "local");
    assert.equal(pred.isPushback, true);
    assert.equal(pred.needsRevision, true);
    assert.equal(pred.confidence, 0.89);

    const evalRes = await twin.evaluateHoldout({
      db,
      playbook: pb.playbook,
      localAi: null,
      dataDir: tmp,
      backend: "heuristic",
      holdoutRatio: 0.35,
      limit: 4,
    });
    assert.ok(evalRes.report.evaluatedCount >= 2);
    assert.ok(fs.existsSync(path.join(tmp, "eval-report.json")));
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PreInvocation and Stop hooks enforce invocationNum, continuationActive, calibration, and fail-open", async () => {
  const tmp = makeTmpDir();
  try {
    const txPath = path.join(tmp, "transcript.jsonl");
    const draftText =
      "I created a single-piece 3D model and skipped checking printability or splitting it into separate parts. You can try slicing it yourself if you want.";
    fs.writeFileSync(
      txPath,
      [
        JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\nDesign a 3D printed mounting box\n</USER_REQUEST>" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", content: draftText }),
      ].join("\n") + "\n",
      "utf8"
    );

    const mockLocalAi = {
      embed: async () => ({ ok: false, vector: null }),
      extractJson: async () => ({
        ok: true,
        data: {
          reaction: "pushback_quality",
          isPushback: true,
          needsRevision: true,
          confidence: 0.91,
          predictedUserReply: "Split this into printable pieces with pegs.",
          blindSpots: ["No print_kit split"],
          suggestedFixes: ["Split into printable parts and run cad-print-check"],
        },
      }),
    };

    // 1. PreInvocation with invocationNum > 0 must return {}
    const skipPre = await twin.handlePreInvocation(
      { invocationNum: 2, conversationId: "conv-1", lastUserInput: "Design a 3D printed mounting box" },
      { dataDir: tmp, localAi: mockLocalAi }
    );
    assert.deepEqual(skipPre, {});

    // 2. PreInvocation with invocationNum === 0 injects strict protojson injectSteps
    const pre0 = await twin.handlePreInvocation(
      { invocationNum: 0, conversationId: "conv-1", lastUserInput: "Design a 3D printed mounting box" },
      { dataDir: tmp, localAi: mockLocalAi }
    );
    assert.ok(Array.isArray(pre0.injectSteps));
    assert.equal(pre0.injectSteps.length, 1);
    assert.ok(pre0.injectSteps[0].systemMessage.systemMessage.includes("<user-twin-brief"));

    // 2b. Repeated PreInvocation with same (conversationId, lastUserInput) debounces cleanly
    const pre0Repeat = await twin.handlePreInvocation(
      { invocationNum: 0, conversationId: "conv-1", lastUserInput: "Design a 3D printed mounting box" },
      { dataDir: tmp, localAi: mockLocalAi }
    );
    assert.deepEqual(pre0Repeat, {});

    // 3. Stop hook with continuationActive: true must immediately allow stop
    const stopGuard = await twin.handleStop(
      { continuationActive: true, terminationReason: "NO_TOOL_CALL", transcriptPath: txPath, conversationId: "conv-1" },
      { dataDir: tmp, localAi: mockLocalAi }
    );
    assert.deepEqual(stopGuard, {});

    // 4. Stop hook in shadow mode logs prediction but returns {}
    twin.saveConfig(tmp, { mode: "shadow", minConfidence: 0.78 });
    const stopShadow = await twin.handleStop(
      { continuationActive: false, terminationReason: "NO_TOOL_CALL", transcriptPath: txPath, conversationId: "conv-1" },
      { dataDir: tmp, localAi: mockLocalAi }
    );
    assert.deepEqual(stopShadow, {});

    // 5. Stop hook in active mode with high-confidence pushback returns continue + reason
    twin.saveConfig(tmp, { mode: "active", minConfidence: 0.78 });
    const stopActive = await twin.handleStop(
      { continuationActive: false, terminationReason: "NO_TOOL_CALL", transcriptPath: txPath, conversationId: "conv-1" },
      { dataDir: tmp, localAi: mockLocalAi }
    );
    assert.equal(stopActive.decision, "continue");
    assert.ok(stopActive.reason.includes("User Twin Pre-Flight Review"));

    // 5b. Wakeup with identical userRequest must NOT resolve the open Stop prediction
    await twin.handlePreInvocation(
      { invocationNum: 0, conversationId: "conv-1", lastUserInput: "Design a 3D printed mounting box" },
      { dataDir: tmp, localAi: mockLocalAi }
    );
    let midStore = twin.openStore(tmp);
    assert.equal(twin.getCorpusStats(midStore.db).predictions.resolved, 0);
    midStore.db.close();

    // 6. Next turn PreInvocation resolves open prediction against actual user reply
    await twin.handlePreInvocation(
      { invocationNum: 0, conversationId: "conv-1", lastUserInput: "This won't 3-D print well, break it up." },
      { dataDir: tmp, localAi: mockLocalAi }
    );

    const { db } = twin.openStore(tmp);
    const stats = twin.getCorpusStats(db);
    assert.ok(stats.predictions.resolved >= 1);
    assert.equal(stats.predictions.matchedPushback, 1);
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
