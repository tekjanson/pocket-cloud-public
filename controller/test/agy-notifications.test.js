"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { execFileSync } = require("node:child_process");

const {
  generateVapidKeys,
  buildVapidAuthHeader,
  encryptWebPushPayload,
  createWebPushManager,
} = require("../../agent/web-push");

const {
  createAgyCore,
  isBackgroundSessionSource,
  isBackgroundSession,
  deriveCleanSessionTitle,
  classifySessionAttention,
  extractAttentionSnippet,
  resolveDefaultPushClickBaseUrl,
  normalizePushConfig,
  sanitizeNtfyActions,
  sendNtfyNotification,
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
    openUrlOnTap: false,
    openTarget: "ios_app",
  });

  assert.equal(shouldSendPushForAttention(cfg, "completed"), false);
  assert.equal(shouldSendPushForAttention(cfg, "question"), true);
  assert.equal(shouldSendPushForAttention(cfg, "error"), true);

  const allCfg = normalizePushConfig({ ...cfg, mode: "all" });
  assert.equal(shouldSendPushForAttention(allCfg, "completed"), true);
  assert.equal(shouldSendPushForAttention({ ...allCfg, enabled: false }, "error"), false);
  assert.equal(shouldSendPushForAttention({ ...allCfg, topic: "" }, "error"), false);

  const payload = buildPushPayloadForSession(
    { id: "sess-1", title: "Fix cluster sync", workspaceName: "pocket-cloud" },
    { attentionKind: "question", attentionLabel: "Needs thoughts", attentionSnippet: "Proceed with rollout?" },
    allCfg
  );
  assert.equal(payload.priority, 4);
  assert.deepEqual(payload.tags, ["question", "robot"]);
  assert.equal(payload.title, "AGY Needs thoughts: Fix cluster sync");
  assert.equal(payload.message, "[pocket-cloud] Proceed with rollout?");
  assert.equal(payload.clickUrl, "");
  assert.equal(payload.actions.length, 1);
  assert.equal(payload.actions[0].label, "Open in Pocket Cloud");
  assert.match(payload.actions[0].url, /^pocketcloud:\/\/open\?tab=agy&base=http%3A%2F%2Fpocket-cloud\.local%3A8080&session=sess-1$/);
  assert.equal(payload.targetUrl, "/#agy?session=sess-1");

  const browserCfg = normalizePushConfig({ ...allCfg, openTarget: "browser" });
  const browserPayload = buildPushPayloadForSession(
    { id: "sess-1", title: "Fix cluster sync", workspaceName: "pocket-cloud" },
    { attentionKind: "question", attentionLabel: "Needs thoughts", attentionSnippet: "Proceed with rollout?" },
    browserCfg
  );
  assert.deepEqual(browserPayload.actions, [{ action: "view", label: "Open AGY", url: "http://pocket-cloud.local:8080/#agy?session=sess-1", clear: true }]);

  const optInCfg = normalizePushConfig({ ...allCfg, openUrlOnTap: true });
  const optInPayload = buildPushPayloadForSession(
    { id: "sess-1", title: "Fix cluster sync", workspaceName: "pocket-cloud" },
    { attentionKind: "question", attentionLabel: "Needs thoughts", attentionSnippet: "Proceed with rollout?" },
    optInCfg
  );
  assert.match(optInPayload.clickUrl, /^pocketcloud:\/\/open\?tab=agy&base=http%3A%2F%2Fpocket-cloud\.local%3A8080&session=sess-1$/);
  assert.equal(optInPayload.actions, null);

  const browserOptInCfg = normalizePushConfig({ ...allCfg, openTarget: "browser", openUrlOnTap: true });
  const browserOptInPayload = buildPushPayloadForSession(
    { id: "sess-1", title: "Fix cluster sync", workspaceName: "pocket-cloud" },
    { attentionKind: "question", attentionLabel: "Needs thoughts", attentionSnippet: "Proceed with rollout?" },
    browserOptInCfg
  );
  assert.equal(browserOptInPayload.clickUrl, "http://pocket-cloud.local:8080/#agy?session=sess-1");
  assert.equal(browserOptInPayload.actions, null);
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
    assert.equal(sent.click, undefined);
    assert.deepEqual(sent.actions, [{ action: "view", label: "Open in Pocket Cloud", url: "pocketcloud://open?tab=agy&base=http%3A%2F%2Fpocket-cloud.local%3A8080", clear: true }]);

    const optInTestRes = await core2.sendTestPush({ openUrlOnTap: true });
    assert.equal(optInTestRes.ok, true);
    const sentOptIn = JSON.parse(calls[1].opts.body);
    assert.equal(sentOptIn.click, "pocketcloud://open?tab=agy&base=http%3A%2F%2Fpocket-cloud.local%3A8080");
    assert.equal(sentOptIn.actions, undefined);

    const browserTestRes = await core2.sendTestPush({ openUrlOnTap: true, openTarget: "browser" });
    assert.equal(browserTestRes.ok, true);
    const sentBrowser = JSON.parse(calls[2].opts.body);
    assert.equal(sentBrowser.click, "http://pocket-cloud.local:8080/#agy");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("resolveDefaultPushClickBaseUrl prefers remote-config.json URL or handle and createAgyCore uses it", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-push-remote-test-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  fs.mkdirSync(clusterDir, { recursive: true });

  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, text: async () => "{}" };
  };

  try {
    assert.equal(resolveDefaultPushClickBaseUrl(clusterDir), "http://pocket-cloud.local:8080");

    fs.writeFileSync(
      path.join(clusterDir, "remote-config.json"),
      JSON.stringify({ handle: "demo-cluster" }),
      "utf8"
    );
    assert.equal(resolveDefaultPushClickBaseUrl(clusterDir), "https://demo-cluster.pocket-cloud.dev");

    fs.writeFileSync(path.join(clusterDir, "cloudflare.env"), "CLOUDFLARE_DOMAIN=example.org\n", "utf8");
    assert.equal(resolveDefaultPushClickBaseUrl(clusterDir), "https://demo-cluster.example.org");

    fs.writeFileSync(
      path.join(clusterDir, "remote-config.json"),
      JSON.stringify({ handle: "demo-cluster", url: "https://demo-cluster.example.com/" }),
      "utf8"
    );
    assert.equal(resolveDefaultPushClickBaseUrl(clusterDir), "https://demo-cluster.example.com");

    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", fetchImpl: mockFetch });
    const initial = core.getPushConfig();
    assert.equal(initial.defaultClickBaseUrl, "https://demo-cluster.example.com");
    assert.equal(initial.clickBaseUrl, "https://demo-cluster.example.com");

    core.updatePushConfig({ enabled: true, generateTopic: true });
    const testRes = await core.sendTestPush();
    assert.equal(testRes.ok, true);
    assert.equal(calls.length, 1);
    const sent = JSON.parse(calls[0].opts.body);
    assert.equal(sent.click, undefined);
    assert.deepEqual(sent.actions, [{ action: "view", label: "Open in Pocket Cloud", url: "pocketcloud://open?tab=agy&base=https%3A%2F%2Fdemo-cluster.example.com", clear: true }]);

    const testOptIn = await core.sendTestPush({ openUrlOnTap: true });
    assert.equal(testOptIn.ok, true);
    const sentOptIn = JSON.parse(calls[1].opts.body);
    assert.equal(sentOptIn.click, "pocketcloud://open?tab=agy&base=https%3A%2F%2Fdemo-cluster.example.com");

    const upd = core.updatePushConfig({ clickBaseUrl: "https://custom.example.net/" });
    assert.equal(upd.push.clickBaseUrl, "https://custom.example.net");
    assert.equal(upd.push.defaultClickBaseUrl, "https://demo-cluster.example.com");

    const coreReloaded = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", fetchImpl: mockFetch });
    assert.equal(coreReloaded.getPushConfig().clickBaseUrl, "https://custom.example.net");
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

test("sanitizeNtfyActions, sendCustomPush, and generic push suppression for pocket-call-worker", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-custom-push-test-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  fs.mkdirSync(clusterDir, { recursive: true });

  const mockAgyPath = path.join(tmpRoot, "mock-agy");
  fs.writeFileSync(
    mockAgyPath,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-supp-1" }) + "\\n");
process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Finished worker task." } }) + "\\n");
`,
    "utf8"
  );
  fs.chmodSync(mockAgyPath, 0o755);

  const prevAgyBin = process.env.AGY_BIN;
  process.env.AGY_BIN = mockAgyPath;

  const pushCalls = [];
  const mockFetch = async (url, opts) => {
    pushCalls.push({ url, opts, body: JSON.parse(opts.body || "{}") });
    return { ok: true, status: 200, text: async () => "{}" };
  };

  try {
    const cleanActions = sanitizeNtfyActions([
      { action: "view", label: "Read Summary", url: "https://example.test/pocket-call/?action=summary", clear: true },
      {
        action: "http",
        label: "Ring Phone",
        url: "https://example.test/pocket-call/api/callbacks/cb_1/trigger",
        method: "POST",
        headers: {
          "X-Callback-Token": "tok_abc",
          "X-Cluster-Token": "MUST_STRIP",
          Authorization: "Bearer MUST_STRIP",
        },
        clear: true,
      },
      { action: "view", label: "Ignored Non-HTTP", url: "javascript:alert(1)" },
    ]);
    assert.equal(cleanActions.length, 2);
    assert.equal(cleanActions[1].headers["X-Callback-Token"], "tok_abc");
    assert.equal("X-Cluster-Token" in cleanActions[1].headers, false);
    assert.equal("Authorization" in cleanActions[1].headers, false);

    const ntfyRes = await sendNtfyNotification({
      topic: "demo-topic",
      title: "Worker Ready",
      message: "Finished.",
      actions: cleanActions,
      fetchImpl: mockFetch,
    });
    assert.equal(ntfyRes.ok, true);
    assert.equal(pushCalls[0].body.actions.length, 2);

    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", fetchImpl: mockFetch });
    core.updatePushConfig({ enabled: true, topic: "demo-topic", clickBaseUrl: "https://example.test" });

    const customRes = await core.sendCustomPush({
      title: "Pocket Call Ready",
      message: "Your briefing is ready.",
      actions: cleanActions,
    });
    assert.equal(customRes.ok, true);
    assert.equal(customRes.clickBaseUrl, "https://example.test");
    assert.equal(pushCalls.length, 2);
    assert.equal(pushCalls[1].body.actions.length, 2);

    // Generic completion push is suppressed for pocket-call-worker
    const workerStart = core.startChatTurn({
      prompt: "Run worker task",
      source: "pocket-call-worker",
      suppressPush: true,
    });
    assert.ok(workerStart.runId);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(pushCalls.length, 2, "Expected zero generic AGY completion pushes for pocket-call-worker");
  } finally {
    if (prevAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgyBin;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("background source classification, clean titles, JSON snippet extraction, custom push dedupe, and session retention", async () => {
  assert.equal(isBackgroundSessionSource("pocket-call"), true);
  assert.equal(isBackgroundSessionSource("pocket-call-worker"), true);
  assert.equal(isBackgroundSessionSource("riddles-diary-workload"), true);
  assert.equal(isBackgroundSessionSource("even-caster"), true);
  assert.equal(isBackgroundSessionSource("eval"), true);
  assert.equal(isBackgroundSessionSource("custom-worker"), true);
  assert.equal(isBackgroundSessionSource("pocket-cloud-ui"), false);
  assert.equal(isBackgroundSessionSource(""), false);

  assert.equal(
    deriveCleanSessionTitle("You are an asynchronous Pocket Call background engineering worker.\n\nTask Title: Fix audio latency\n\nBrief: ...", "pocket-call-worker"),
    "Fix audio latency"
  );
  assert.equal(
    deriveCleanSessionTitle("[Cross-Surface Continuity Capsule]\nBrief: title=Check kitchen lights | workspace=cluster\nUser: Turn off kitchen lights", "pocket-call"),
    "Check kitchen lights"
  );
  assert.equal(
    deriveCleanSessionTitle("[Surface handoff: pocket-call -> pocket-call]\nUser: You are Pocket Call...\nUser: How is the garage door?", "pocket-call"),
    "How is the garage door?"
  );
  assert.equal(
    deriveCleanSessionTitle("Deploy the updated dashboard\nMore details", "pocket-cloud-ui"),
    "Deploy the updated dashboard"
  );

  assert.equal(
    extractAttentionSnippet('{"spokenSummary":"All lights in kitchen are off.","memoryOps":[]}', null, []),
    "All lights in kitchen are off."
  );
  assert.equal(
    extractAttentionSnippet('{"summary":"Diary page updated with sensor graph."}', null, []),
    "Diary page updated with sensor graph."
  );

  assert.equal(
    isBackgroundSession({ title: "[Cross-Surface Continuity Capsule]", source: "pocket-cloud" }),
    true
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hygiene-test-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  fs.mkdirSync(clusterDir, { recursive: true });

  const mockAgyPath = path.join(tmpRoot, "mock-agy");
  fs.writeFileSync(
    mockAgyPath,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-hyg-1" }) + "\\n");
process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "{\\"summary\\":\\"Done.\\"}" } }) + "\\n");
`,
    "utf8"
  );
  fs.chmodSync(mockAgyPath, 0o755);

  const prevAgyBin = process.env.AGY_BIN;
  process.env.AGY_BIN = mockAgyPath;

  const pushCalls = [];
  const mockFetch = async (url, opts) => {
    pushCalls.push({ url, opts, body: JSON.parse(opts.body || "{}") });
    return { ok: true, status: 200, text: async () => "{}" };
  };

  try {
    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", fetchImpl: mockFetch });

    // sendCustomPush skips when push is disabled unless force=true
    const skipped = await core.sendCustomPush({ title: "Alert", message: "Test", topicOverride: "demo-topic" });
    assert.equal(skipped.ok, false);
    assert.equal(skipped.skipped, true);
    assert.equal(pushCalls.length, 0);

    core.updatePushConfig({ enabled: true, topic: "demo-topic", mode: "all" });

    // sendCustomPush deduplicates identical bursts within 30s
    const p1 = await core.sendCustomPush({ title: "Worker Ready", message: "Done." });
    const p2 = await core.sendCustomPush({ title: "Worker Ready", message: "Done." });
    assert.equal(p1.ok, true);
    assert.equal(p2.ok, true);
    assert.equal(p2.deduplicated, true);
    assert.equal(pushCalls.length, 1);

    // Generic completion push is suppressed for riddles-diary-workload, even-caster, and eval without explicit suppressPush
    for (const src of ["riddles-diary-workload", "even-caster", "eval"]) {
      const started = core.startChatTurn({ prompt: `Run ${src}`, source: src });
      await new Promise((r) => setTimeout(r, 150));
      assert.ok(started.runId);
    }
    assert.equal(pushCalls.length, 1, "Expected zero generic AGY completion pushes for background sources");

    // Session retention keeps interactive sessions intact even when >15 background sessions exist
    const interactive = core.createSession({ title: "Interactive Chat", source: "pocket-cloud-ui" });
    for (let i = 0; i < 20; i += 1) {
      core.createSession({ title: `BG Worker ${i}`, source: "pocket-call-worker" });
    }
    const remaining = core.listSessions();
    assert.equal(remaining.some((s) => s.id === interactive.id), true);
    assert.equal(remaining.filter((s) => s.isBackground).length, 15);
  } finally {
    if (prevAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgyBin;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("web-push VAPID keys, JWT auth header, RFC 8291 encryption round-trip, and subscription pruning", async () => {
  const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const unb64url = (str) => {
    const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
    return Buffer.from(s + "=".repeat((4 - (s.length % 4)) % 4), "base64");
  };

  const keys = generateVapidKeys();
  const pubRaw = unb64url(keys.publicKey);
  assert.equal(pubRaw.length, 65);
  assert.equal(pubRaw[0], 0x04);
  assert.match(keys.privateKeyPem, new RegExp(["BEGIN ", "PRIVATE KEY"].join("")));

  const authHeader = buildVapidAuthHeader({
    endpoint: "https://web.push.apple.com/QAbc123",
    publicKey: keys.publicKey,
    privateKeyPem: keys.privateKeyPem,
    nowSec: 1700000000,
  });
  const m = authHeader.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+),\s*k=(.+)$/);
  assert.ok(m);
  assert.equal(m[4], keys.publicKey);
  const jwtPayload = JSON.parse(unb64url(m[2]).toString("utf8"));
  assert.equal(jwtPayload.aud, "https://web.push.apple.com");
  assert.equal(jwtPayload.exp, 1700000000 + 12 * 3600);
  const verifyPub = crypto.createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: b64url(pubRaw.subarray(1, 33)),
      y: b64url(pubRaw.subarray(33, 65)),
    },
    format: "jwk",
  });
  const sigValid = crypto.verify(
    "sha256",
    Buffer.from(`${m[1]}.${m[2]}`, "utf8"),
    { key: verifyPub, dsaEncoding: "ieee-p1363" },
    unb64url(m[3])
  );
  assert.equal(sigValid, true);

  // Simulated browser ECDH key + auth secret -> RFC 8291 decrypt check
  const uaEcdh = crypto.createECDH("prime256v1");
  uaEcdh.generateKeys();
  const authSecret = crypto.randomBytes(16);
  const originalPayload = { title: "AGY Done", body: "Turn completed.", url: "/#agy", app: "agy" };
  const encrypted = encryptWebPushPayload({
    payload: JSON.stringify(originalPayload),
    p256dh: b64url(uaEcdh.getPublicKey()),
    auth: b64url(authSecret),
  });
  const salt = encrypted.subarray(0, 16);
  const rs = encrypted.readUInt32BE(16);
  const idlen = encrypted.readUInt8(20);
  assert.equal(rs, 4096);
  assert.equal(idlen, 65);
  const asPublic = encrypted.subarray(21, 21 + idlen);
  const ciphertext = encrypted.subarray(21 + idlen, encrypted.length - 16);
  const authTag = encrypted.subarray(encrypted.length - 16);

  const ecdhSecret = uaEcdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaEcdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));
  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  assert.equal(decrypted[decrypted.length - 1], 0x02);
  assert.deepEqual(JSON.parse(decrypted.subarray(0, decrypted.length - 1).toString("utf8")), originalPayload);

  // Manager persistence, deduplication, 410 pruning, and agyCore fan-out
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-webpush-test-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  fs.mkdirSync(clusterDir, { recursive: true });

  const deliveries = [];
  const mockFetch = async (url, opts) => {
    const u = String(url);
    deliveries.push({ url: u, opts });
    if (u.includes("gone.example")) {
      return { ok: false, status: 410, text: async () => "Gone" };
    }
    return { ok: true, status: 201, text: async () => "" };
  };

  try {
    const mgr = createWebPushManager({ clusterDir, fetchImpl: mockFetch });
    const subOk = {
      endpoint: "https://fcm.googleapis.com/fcm/send/sub-1",
      keys: { p256dh: b64url(uaEcdh.getPublicKey()), auth: b64url(authSecret) },
    };
    const subGone = {
      endpoint: "https://gone.example/push/sub-2",
      keys: { p256dh: b64url(uaEcdh.getPublicKey()), auth: b64url(authSecret) },
    };
    assert.equal(mgr.subscribe({ subscription: subOk, label: "Pixel" }).ok, true);
    assert.equal(mgr.subscribe({ subscription: subOk, label: "Pixel Updated" }).subscriptionCount, 1);
    assert.equal(mgr.subscribe({ subscription: subGone, label: "Old Tab" }).subscriptionCount, 2);

    const res = await mgr.sendToAll({ title: "Test", body: "Hello", url: "/#agy" });
    assert.equal(res.sent, 1);
    assert.equal(res.pruned, 1);
    assert.equal(mgr.getStatus().subscriptionCount, 1);

    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", fetchImpl: mockFetch });
    const testPush = await core.sendTestPush();
    assert.equal(testPush.ok, true);
    assert.equal(testPush.webPush.sent, 1);
    const customPush = await core.sendCustomPush({ title: "Pocket Call", message: "Ready", targetUrl: "/pocket-call/?action=callback" });
    assert.equal(customPush.ok, true);
    assert.equal(customPush.webPush.sent, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("video-token-burner runs as hidden background session with zero pushes and preserves forceModel", async () => {
  assert.equal(isBackgroundSessionSource("video-token-burner"), true);
  assert.equal(isBackgroundSessionSource("custom-burner"), true);
  assert.equal(
    isBackgroundSession({
      title: "You are the Pocket Cloud Video Studio Quality Perfection Director running Token Burner Spin #2.",
      source: "pocket-cloud",
    }),
    true
  );
  assert.equal(
    isBackgroundSession({
      title: "Burner #2 [craft-animation] demo-vid",
      source: "pocket-cloud",
    }),
    true
  );
  assert.equal(
    deriveCleanSessionTitle(
      "You are the Pocket Cloud Video Studio Quality Perfection Director running Token Burner Spin #3.\nProject: demo-vid (Demo)\n",
      "video-token-burner"
    ),
    "Burner #3 · demo-vid"
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-burner-bg-test-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  fs.mkdirSync(clusterDir, { recursive: true });

  const mockAgyPath = path.join(tmpRoot, "mock-agy");
  fs.writeFileSync(
    mockAgyPath,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv-burner-1" }) + "\\n");
process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Polished video draft." } }) + "\\n");
`,
    "utf8"
  );
  fs.chmodSync(mockAgyPath, 0o755);

  const prevAgyBin = process.env.AGY_BIN;
  process.env.AGY_BIN = mockAgyPath;

  const pushCalls = [];
  const webPushCalls = [];
  const mockFetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("fcm.googleapis.com")) {
      webPushCalls.push({ url: u, opts });
      return { ok: true, status: 201, text: async () => "" };
    }
    pushCalls.push({ url: u, opts, body: JSON.parse(opts.body || "{}") });
    return { ok: true, status: 200, text: async () => "{}" };
  };

  try {
    const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    const uaEcdh = crypto.createECDH("prime256v1");
    uaEcdh.generateKeys();
    const authSecret = crypto.randomBytes(16);

    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", fetchImpl: mockFetch });
    core.updatePushConfig({ enabled: true, topic: "demo-topic", mode: "all" });
    core.updateEconomyConfig({ mode: "on" });
    core.subscribeWebPush({
      subscription: {
        endpoint: "https://fcm.googleapis.com/fcm/send/burner-sub-1",
        keys: { p256dh: b64url(uaEcdh.getPublicKey()), auth: b64url(authSecret) },
      },
      label: "Test Phone",
    });

    const job = core.enqueueJob({
      title: "Burner #1 [genesis] demo-vid",
      prompt: "You are the Pocket Cloud Video Studio Quality Perfection Director running Token Burner Spin #1.\nProject: demo-vid (Demo)",
      workspace: tmpRoot,
      model: "gemini-4-neon-xhigh",
      forceModel: true,
      mode: "auto",
      source: "video-token-burner",
      suppressPush: true,
      hidden: true,
    });
    assert.equal(job.isBackground, true);
    assert.equal(job.suppressPush, true);
    assert.equal(job.hidden, true);

    await new Promise((r) => setTimeout(r, 350));

    assert.equal(pushCalls.length, 0, "Expected zero ntfy pushes for video-token-burner");
    assert.equal(webPushCalls.length, 0, "Expected zero Web Push deliveries for video-token-burner");

    const q = core.listQueue();
    assert.equal(q.length, 1);
    assert.equal(q[0].isBackground, true);
    assert.equal(q[0].status, "done");

    const sess = core.getSession(q[0].sessionId);
    assert.ok(sess);
    assert.equal(sess.isBackground, true);
    assert.equal(sess.hidden, true);
    assert.equal(sess.needsAttention, false);
    assert.equal(sess.title, "Burner #1 [genesis] demo-vid");
    assert.equal(sess.model, "gemini-4-neon-xhigh");

    const info = core.getInfo();
    assert.equal(info.attentionCount, 0);
    assert.equal(info.activeRunsCount, 0);
    assert.equal(info.queuePendingCount, 0);
  } finally {
    if (prevAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgyBin;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
