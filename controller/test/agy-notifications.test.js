"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { execFileSync } = require("node:child_process");

const {
  createAgyCore,
  classifySessionAttention,
  extractAttentionSnippet,
  normalizePushConfig,
  shouldSendPushForAttention,
  buildPushPayloadForSession,
} = require("../../agent/agy-core");

test("extractAttentionSnippet prefers trailing question and strips fenced code", () => {
  const md = [
    "### Summary",
    "Updated the config:",
    "```js",
    "const broken = true; // not a user question?",
    "```",
    "**Next step**",
    "Should I deploy this change to all nodes now?",
  ].join("\n");
  assert.equal(extractAttentionSnippet(md, null, []), "Should I deploy this change to all nodes now?");
  assert.equal(
    extractAttentionSnippet("ignored", "Permission denied writing /etc/foo\nstack line", []),
    "Permission denied writing /etc/foo"
  );
  assert.equal(extractAttentionSnippet("", null, [{ name: "run_command" }]), "Used 1 tool");
});

test("classifySessionAttention detects running, error, permission, plan, question, completed, flagged, and idle", () => {
  const now = Date.parse("2026-11-24T19:00:00.000Z");

  // Running via activeRun
  const runningSess = {
    id: "s-run",
    mode: "auto",
    updatedAt: "2026-11-24T18:59:00.000Z",
    messages: [
      { role: "user", text: "Fix it" },
      { role: "assistant", status: "streaming", tools: [{ name: "edit_file", state: "ACTIVE" }] },
    ],
  };
  const rAtt = classifySessionAttention(runningSess, { runId: "run-1", status: "running", startedAt: "2026-11-24T18:59:00.000Z" }, now);
  assert.equal(rAtt.runStatus, "running");
  assert.equal(rAtt.activeRunId, "run-1");
  assert.equal(rAtt.activeTool, "edit_file");
  assert.equal(rAtt.needsAttention, false);
  assert.equal(rAtt.attentionKind, "running");

  // Unread question
  const qSess = {
    id: "s-q",
    mode: "auto",
    lastSeenAt: "2026-11-24T18:50:00.000Z",
    lastCompletedAt: "2026-11-24T18:55:00.000Z",
    messages: [
      { role: "user", text: "Check" },
      { role: "assistant", status: "done", text: "Found two options. Which one would you like me to use?" },
    ],
  };
  const qAtt = classifySessionAttention(qSess, null, now);
  assert.equal(qAtt.needsAttention, true);
  assert.equal(qAtt.unread, true);
  assert.equal(qAtt.attentionKind, "question");
  assert.equal(qAtt.attentionLabel, "Needs thoughts");

  // Unread via ask_question tool
  const aqSess = {
    id: "s-aq",
    mode: "auto",
    lastSeenAt: "2026-11-24T18:50:00.000Z",
    lastCompletedAt: "2026-11-24T18:55:00.000Z",
    messages: [
      { role: "assistant", status: "done", text: "Waiting on input.", tools: [{ name: "ask_question", state: "DONE" }] },
    ],
  };
  assert.equal(classifySessionAttention(aqSess, null, now).attentionKind, "question");

  // Plan mode unread
  const planSess = {
    id: "s-plan",
    mode: "plan",
    lastSeenAt: "2026-11-24T18:50:00.000Z",
    lastCompletedAt: "2026-11-24T18:55:00.000Z",
    messages: [{ role: "assistant", status: "done", text: "Here is the implementation plan." }],
  };
  const pAtt = classifySessionAttention(planSess, null, now);
  assert.equal(pAtt.needsAttention, true);
  assert.equal(pAtt.attentionKind, "plan");
  assert.equal(pAtt.attentionLabel, "Plan review");

  // Permission error
  const permSess = {
    id: "s-perm",
    mode: "safe",
    lastSeenAt: "2026-11-24T18:50:00.000Z",
    lastCompletedAt: "2026-11-24T18:55:00.000Z",
    messages: [{ role: "assistant", status: "error", error: "Action required higher permission (edit_file)" }],
  };
  const permAtt = classifySessionAttention(permSess, null, now);
  assert.equal(permAtt.needsAttention, true);
  assert.equal(permAtt.attentionKind, "permission");
  assert.equal(permAtt.attentionLabel, "Permission");

  // Generic error
  const errSess = {
    id: "s-err",
    mode: "auto",
    lastSeenAt: "2026-11-24T18:50:00.000Z",
    lastCompletedAt: "2026-11-24T18:55:00.000Z",
    messages: [{ role: "assistant", status: "error", error: "agy exited with code 1" }],
  };
  assert.equal(classifySessionAttention(errSess, null, now).attentionKind, "error");

  // Completed reply ready
  const doneSess = {
    id: "s-done",
    mode: "auto",
    lastSeenAt: "2026-11-24T18:50:00.000Z",
    lastCompletedAt: "2026-11-24T18:55:00.000Z",
    messages: [{ role: "assistant", status: "done", text: "All tests passed." }],
  };
  const dAtt = classifySessionAttention(doneSess, null, now);
  assert.equal(dAtt.needsAttention, true);
  assert.equal(dAtt.attentionKind, "completed");
  assert.equal(dAtt.attentionLabel, "Reply ready");

  // Caught up + Flagged
  const idleSess = {
    id: "s-idle",
    mode: "auto",
    lastSeenAt: "2026-11-24T18:56:00.000Z",
    lastCompletedAt: "2026-11-24T18:55:00.000Z",
    messages: [{ role: "assistant", status: "done", text: "All tests passed." }],
  };
  assert.equal(classifySessionAttention(idleSess, null, now).needsAttention, false);
  const flaggedAtt = classifySessionAttention({ ...idleSess, flagged: true }, null, now);
  assert.equal(flaggedAtt.needsAttention, true);
  assert.equal(flaggedAtt.attentionKind, "flagged");

  // Legacy session without lastSeenAt: old completed does not spam, recent question does alert
  const oldLegacy = {
    id: "s-leg-old",
    mode: "auto",
    updatedAt: "2026-11-23T10:00:00.000Z",
    messages: [{ role: "assistant", status: "done", text: "Old question?" }],
  };
  assert.equal(classifySessionAttention(oldLegacy, null, now).needsAttention, false);

  const recentLegacyQ = {
    id: "s-leg-new",
    mode: "auto",
    updatedAt: "2026-11-24T18:30:00.000Z",
    messages: [{ role: "assistant", status: "done", text: "Should I proceed?" }],
  };
  assert.equal(classifySessionAttention(recentLegacyQ, null, now).needsAttention, true);
});

test("createAgyCore recovers stale streaming sessions and supports ackSession / ackAllSessions / getInfo", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-notif-test-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  fs.mkdirSync(clusterDir, { recursive: true });

  const nowIso = new Date().toISOString();
  const earlierIso = new Date(Date.now() - 60000).toISOString();
  const seedSessions = [
    {
      id: "sess-stale",
      title: "Stale Interrupted Session",
      workspace: tmpRoot,
      workspaceName: "tmp",
      model: "gemini-3.8-flash-high",
      mode: "auto",
      createdAt: earlierIso,
      updatedAt: earlierIso,
      lastSeenAt: earlierIso,
      messages: [
        { id: "u1", role: "user", text: "Do thing" },
        { id: "a1", role: "assistant", status: "streaming", text: "Working...", tools: [] },
      ],
    },
    {
      id: "sess-q",
      title: "Needs Decision",
      workspace: tmpRoot,
      workspaceName: "tmp",
      model: "gemini-3.8-flash-high",
      mode: "auto",
      createdAt: earlierIso,
      updatedAt: nowIso,
      lastSeenAt: earlierIso,
      lastCompletedAt: nowIso,
      messages: [
        { id: "u2", role: "user", text: "Check" },
        { id: "a2", role: "assistant", status: "done", text: "Which database should we pick?", finishedAt: nowIso },
      ],
    },
  ];
  fs.writeFileSync(path.join(clusterDir, "agy-sessions.json"), JSON.stringify(seedSessions, null, 2));

  try {
    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node" });

    // 1. Stale streaming message recovered to error and flagged for attention
    const stale = core.getSession("sess-stale");
    assert.equal(stale.messages[1].status, "error");
    assert.match(stale.messages[1].error, /restarted/i);
    assert.equal(stale.needsAttention, true);
    assert.equal(stale.attentionKind, "error");

    // 2. getInfo summarizes attention sessions sorted with error first
    const info1 = core.getInfo();
    assert.equal(info1.attentionCount, 2);
    assert.equal(info1.activeRunsCount, 0);
    assert.equal(info1.attentionSessions.length, 2);
    assert.equal(info1.attentionSessions[0].id, "sess-stale");

    // 3. ackSession marks seen, flag re-flags, ackAll clears
    const ackRes = core.ackSession("sess-stale", { flagged: false });
    assert.equal(ackRes.ok, true);
    assert.equal(ackRes.session.needsAttention, false);
    assert.equal(core.getInfo().attentionCount, 1);

    const flagRes = core.ackSession("sess-stale", { flagged: true });
    assert.equal(flagRes.ok, true);
    assert.equal(flagRes.session.needsAttention, true);
    assert.equal(core.getInfo().attentionCount, 2);

    const allRes = core.ackAllSessions();
    assert.equal(allRes.ok, true);
    assert.equal(allRes.count, 2);
    assert.equal(core.getInfo().attentionCount, 0);

    // 4. Persisted to disk across reload
    const core2 = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node" });
    assert.equal(core2.getInfo().attentionCount, 0);
    assert.equal(core.ackSession("missing-id").notFound, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("loadSessions repairs stale session.model/updatedAt from latest assistant message and launchChatRun mutates live session", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-model-repair-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  fs.mkdirSync(clusterDir, { recursive: true });

  const staleIso = "2026-11-25T18:15:00.000Z";
  const newerIso = "2026-11-25T18:20:00.000Z";
  const seedSessions = [
    {
      id: "sess-model-drift",
      title: "Model Drift Session",
      workspace: tmpRoot,
      workspaceName: "tmp",
      model: "gemini-3.8-flash-high",
      mode: "auto",
      createdAt: staleIso,
      updatedAt: staleIso,
      messages: [
        { id: "u1", role: "user", text: "First turn", createdAt: staleIso },
        { id: "a1", role: "assistant", status: "cancelled", model: "gemini-3.8-flash-high", text: "", createdAt: staleIso },
        { id: "u2", role: "user", text: "Switched to Neon", createdAt: newerIso },
        { id: "a2", role: "assistant", status: "done", model: "gemini-pro-orchestrator-neon", text: "Done", createdAt: newerIso, finishedAt: newerIso },
      ],
    },
  ];
  fs.writeFileSync(path.join(clusterDir, "agy-sessions.json"), JSON.stringify(seedSessions, null, 2));

  try {
    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node" });
    assert.equal(core.getInfo().defaultModel, "gemini-pro-orchestrator-neon");
    const repaired = core.getSession("sess-model-drift");
    assert.equal(repaired.model, "gemini-pro-orchestrator-neon");
    assert.equal(repaired.updatedAt, newerIso);

    const core2 = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node" });
    assert.equal(core2.getSession("sess-model-drift").model, "gemini-pro-orchestrator-neon");
    assert.equal(core2.getSession("sess-model-drift").updatedAt, newerIso);

    const agyCoreSrc = fs.readFileSync(path.join(__dirname, "..", "..", "agent", "agy-core.js"), "utf8");
    const launchFn = agyCoreSrc.slice(agyCoreSrc.indexOf("function launchChatRun("));
    assert.equal(/getSession\s*\(\s*sessionId\s*\)/.test(launchFn), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("normalizePushConfig, shouldSendPushForAttention, and buildPushPayloadForSession sanitize and format cleanly", () => {
  const cfg = normalizePushConfig({
    enabled: 1,
    serverUrl: "https://ntfy.example.com///",
    topic: "my topic!@#_123-abc",
    token: "  tk_secret  ",
    mode: "attention",
    clickBaseUrl: "http://pocket-cloud.local:8080/",
  });
  assert.deepEqual(cfg, {
    enabled: true,
    provider: "ntfy",
    serverUrl: "https://ntfy.example.com",
    topic: "mytopic_123-abc",
    token: "tk_secret",
    mode: "attention",
    clickBaseUrl: "http://pocket-cloud.local:8080",
  });

  assert.equal(shouldSendPushForAttention(cfg, "completed"), false);
  assert.equal(shouldSendPushForAttention(cfg, "question"), true);
  assert.equal(shouldSendPushForAttention(cfg, "error"), true);

  const allCfg = normalizePushConfig({ ...cfg, mode: "all" });
  assert.equal(shouldSendPushForAttention(allCfg, "completed"), true);
  assert.equal(shouldSendPushForAttention({ ...allCfg, enabled: false }, "error"), false);
  assert.equal(shouldSendPushForAttention({ ...allCfg, topic: "" }, "error"), false);

  const payload = buildPushPayloadForSession(
    { title: "Fix cluster sync", workspaceName: "pocket-cloud" },
    { attentionKind: "question", attentionLabel: "Needs thoughts", attentionSnippet: "Proceed with rollout?" },
    allCfg
  );
  assert.equal(payload.priority, 4);
  assert.deepEqual(payload.tags, ["question", "robot"]);
  assert.equal(payload.title, "AGY Needs thoughts: Fix cluster sync");
  assert.equal(payload.message, "[pocket-cloud] Proceed with rollout?");
  assert.equal(payload.clickUrl, "http://pocket-cloud.local:8080/#agy");
});

test("createAgyCore persists push config, redacts token, generates topic, and sends test ntfy JSON", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-push-test-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  fs.mkdirSync(clusterDir, { recursive: true });

  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, text: async () => "{}" };
  };

  try {
    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", fetchImpl: mockFetch });
    const initial = core.getPushConfig();
    assert.equal(initial.enabled, false);
    assert.equal(initial.serverUrl, "https://ntfy.sh");
    assert.equal(initial.hasToken, false);

    const upd1 = core.updatePushConfig({
      enabled: true,
      generateTopic: true,
      token: "tk_abc123",
      mode: "all",
    });
    assert.equal(upd1.ok, true);
    assert.equal(upd1.push.enabled, true);
    assert.match(upd1.push.topic, /^pocket-cloud-agy-[0-9a-f]{12}$/);
    assert.equal(upd1.push.hasToken, true);
    assert.equal("token" in upd1.push, false);

    // Updating enabled/mode without token preserves existing token
    const upd2 = core.updatePushConfig({ mode: "attention" });
    assert.equal(upd2.push.hasToken, true);
    assert.equal(upd2.push.mode, "attention");
    assert.equal(upd2.push.topic, upd1.push.topic);

    // Reloading from disk keeps config
    const core2 = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", fetchImpl: mockFetch });
    assert.equal(core2.getInfo().push.topic, upd1.push.topic);
    assert.equal(core2.getInfo().push.hasToken, true);

    const testRes = await core2.sendTestPush();
    assert.equal(testRes.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://ntfy.sh/");
    assert.equal(calls[0].opts.method, "POST");
    assert.equal(calls[0].opts.headers.Authorization, "Bearer tk_abc123");
    const sent = JSON.parse(calls[0].opts.body);
    assert.equal(sent.topic, upd1.push.topic);
    assert.match(sent.title, /Pocket Cloud AGY/);
    assert.match(sent.message, /iPhone push notifications/);
    assert.equal(sent.click, "http://pocket-cloud.local:8080/#agy");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("global Stop hook exits cleanly with {} and skips Pocket Cloud AGY child runs", () => {
  const hookScript = path.join(os.homedir(), ".gemini", "config", "scripts", "agy-ntfy-stop.js");
  if (!fs.existsSync(hookScript)) return;
  const out = execFileSync(process.execPath, [hookScript], {
    input: JSON.stringify({ terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: "test" }),
    env: { ...process.env, POCKET_CLOUD_AGY: "1" },
    encoding: "utf8",
  });
  assert.equal(out.trim(), "{}");
});
