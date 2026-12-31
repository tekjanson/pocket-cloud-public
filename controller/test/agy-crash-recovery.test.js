"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createAgyCore,
  isRecoverableRunError,
  readCompletedReplyFromTranscript,
} = require("../../agent/agy-core");

function setupTmpEnv(prefix = "agy-crash-rec-") {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const clusterDir = path.join(tmpRoot, ".cluster");
  const appDataDir = path.join(tmpRoot, ".gemini", "antigravity-cli");
  const binDir = path.join(tmpRoot, ".local", "bin");
  fs.mkdirSync(clusterDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  return { tmpRoot, clusterDir, appDataDir, binDir, agyPath: path.join(binDir, "agy") };
}

function writeMockAgy(agyPath, scriptBody) {
  fs.writeFileSync(agyPath, `#!/usr/bin/env node\n"use strict";\n${scriptBody}\n`, { mode: 0o755 });
}

function waitForCondition(fn, timeoutMs = 4000, intervalMs = 25) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const res = fn();
        if (res) return resolve(res);
      } catch {}
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("isRecoverableRunError distinguishes transient crashes from non-retryable auth/quota errors", () => {
  assert.equal(isRecoverableRunError("upstream server restarted"), true);
  assert.equal(isRecoverableRunError("Turn stalled with no output for 240s"), true);
  assert.equal(isRecoverableRunError(""), true);
  assert.equal(isRecoverableRunError("401 Unauthorized: bad token"), false);
  assert.equal(isRecoverableRunError("Action required higher permission (run_command)"), false);
  assert.equal(isRecoverableRunError("Quota exceeded / rate limit reached"), false);
});

test("post-result hung-exit recovery finalizes turn as done and reaps lingering CLI", async () => {
  const env = setupTmpEnv("agy-post-result-");
  const pidFile = path.join(env.tmpRoot, "child.pid");
  writeMockAgy(
    env.agyPath,
    `
const fs = require("fs");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
if (process.argv.includes("--version")) { console.log("agy 1.0.0-mock"); process.exit(0); }
console.log(JSON.stringify({ event: "init", conversation_id: "conv_post_result_01", init: { model: "mock", cwd: process.cwd() } }));
console.log(JSON.stringify({ event: "step_update", step_update: { text_delta: "Finished cleanly " } }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv_post_result_01", response: "Finished cleanly even without exit", duration_seconds: 0.2 } }));
// Simulate MCP child or stdio keeping agy alive indefinitely after result
setInterval(() => {}, 1000);
`
  );

  const core = createAgyCore({
    clusterDir: env.clusterDir,
    homeDir: env.tmpRoot,
    appDataDir: env.appDataDir,
    nodeId: "test-node",
    resultExitGraceMs: 120,
    stallTimeoutMs: 5000,
    stallCheckIntervalMs: 100,
    enableOrphanReap: false,
  });

  try {
    const events = [];
    core.onRunEvent((_run, ev) => events.push(ev));
    const started = core.startChatTurn({ prompt: "Do task and hang on exit", workspace: env.tmpRoot });
    const doneEv = await waitForCondition(() => events.find((e) => e.type === "done" || e.type === "error"));
    assert.equal(doneEv.type, "done");
    const sess = core.getSession(started.sessionId);
    const assistant = sess.messages.find((m) => m.role === "assistant");
    assert.equal(assistant.status, "done");
    assert.equal(assistant.text, "Finished cleanly even without exit");

    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    await waitForCondition(() => !isPidAlive(childPid), 3000);
  } finally {
    core.shutdown();
    fs.rmSync(env.tmpRoot, { recursive: true, force: true });
  }
});

test("transcript completion recovery heals stalled turns and startup streaming turns", async () => {
  const env = setupTmpEnv("agy-transcript-rec-");
  const convId = "conv_stalled_transcript_01";
  const trDir = path.join(env.appDataDir, "brain", convId, ".system_generated", "logs");
  fs.mkdirSync(trDir, { recursive: true });
  const trFile = path.join(trDir, "transcript.jsonl");

  writeMockAgy(
    env.agyPath,
    `
const fs = require("fs");
if (process.argv.includes("--version")) { console.log("agy 1.0.0-mock"); process.exit(0); }
console.log(JSON.stringify({ event: "init", conversation_id: ${JSON.stringify(convId)}, init: { model: "mock", cwd: process.cwd() } }));
fs.writeFileSync(${JSON.stringify(trFile)}, JSON.stringify({
  step_index: 5,
  source: "MODEL",
  type: "PLANNER_RESPONSE",
  status: "DONE",
  created_at: new Date().toISOString(),
  content: "Recovered full answer directly from transcript.jsonl"
}) + "\\n");
// Stall silently without emitting result or exiting
setInterval(() => {}, 1000);
`
  );

  const core = createAgyCore({
    clusterDir: env.clusterDir,
    homeDir: env.tmpRoot,
    appDataDir: env.appDataDir,
    nodeId: "test-node",
    stallTimeoutMs: 400,
    toolStallTimeoutMs: 400,
    stallCheckIntervalMs: 50,
    enableOrphanReap: false,
  });

  try {
    const events = [];
    core.onRunEvent((_run, ev) => events.push(ev));
    const started = core.startChatTurn({ prompt: "Answer and stall", workspace: env.tmpRoot });
    const doneEv = await waitForCondition(() => events.find((e) => e.type === "done" || e.type === "error"), 4000);
    assert.equal(doneEv.type, "done");
    const sess = core.getSession(started.sessionId);
    const assistant = sess.messages.find((m) => m.role === "assistant");
    assert.equal(assistant.status, "done");
    assert.equal(assistant.recoveredFromTranscript, true);
    assert.equal(assistant.text, "Recovered full answer directly from transcript.jsonl");

    // Verify loadSessions() also recovers a leftover status:"streaming" turn from transcript on startup
    const startupConvId = "conv_startup_transcript_02";
    const startupTrDir = path.join(env.appDataDir, "brain", startupConvId, ".system_generated", "logs");
    fs.mkdirSync(startupTrDir, { recursive: true });
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(startupTrDir, "transcript.jsonl"),
      JSON.stringify({
        step_index: 9,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        content: "Already completed before restart",
      }) + "\n"
    );
    const directRead = readCompletedReplyFromTranscript({
      homeDir: env.tmpRoot,
      appDataDir: env.appDataDir,
      conversationId: startupConvId,
      sinceIso: nowIso,
    });
    assert.equal(directRead.recovered, true);
    assert.equal(directRead.text, "Already completed before restart");

    fs.writeFileSync(
      path.join(env.clusterDir, "agy-sessions.json"),
      JSON.stringify([
        {
          id: "sess-startup-recovered",
          title: "Startup Recovery",
          conversationId: startupConvId,
          workspace: env.tmpRoot,
          workspaceName: "tmp",
          model: "mock",
          mode: "auto",
          createdAt: nowIso,
          updatedAt: nowIso,
          messages: [
            { id: "u1", role: "user", text: "Finish task", createdAt: nowIso },
            { id: "a1", role: "assistant", status: "streaming", text: "", createdAt: nowIso, tools: [] },
          ],
        },
      ])
    );

    const core2 = createAgyCore({
      clusterDir: env.clusterDir,
      homeDir: env.tmpRoot,
      appDataDir: env.appDataDir,
      nodeId: "test-node",
      enableOrphanReap: false,
    });
    const healed = core2.getSession("sess-startup-recovered");
    assert.equal(healed.messages[1].status, "done");
    assert.equal(healed.messages[1].recoveredFromTranscript, true);
    assert.equal(healed.messages[1].text, "Already completed before restart");
    const launched = [];
    const res = core2.resumeInterruptedSessions({ launcher: (args) => launched.push(args) });
    assert.equal(res.resumed.length, 0);
    assert.equal(launched.length, 0);
    core2.shutdown();
  } finally {
    core.shutdown();
    fs.rmSync(env.tmpRoot, { recursive: true, force: true });
  }
});

test("mid-turn crash triggers bounded auto-recovery and skips non-retryable errors", async () => {
  const env = setupTmpEnv("agy-autorecover-");
  const counterFile = path.join(env.tmpRoot, "count.txt");
  const modeFile = path.join(env.tmpRoot, "mode.txt");
  fs.writeFileSync(counterFile, "0");
  fs.writeFileSync(modeFile, "crash_once");

  writeMockAgy(
    env.agyPath,
    `
const fs = require("fs");
if (process.argv.includes("--version")) { console.log("agy 1.0.0-mock"); process.exit(0); }
const n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf8").trim()) + 1;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
console.log(JSON.stringify({ event: "init", conversation_id: "conv_recover_loop_01", init: { model: "mock", cwd: process.cwd() } }));
if (mode === "crash_once" && n === 1) {
  console.error("upstream server restarted");
  process.exit(1);
}
if (mode === "always_crash") {
  console.error("transient connection reset");
  process.exit(1);
}
if (mode === "unrecoverable") {
  console.error("401 Unauthorized");
  process.exit(1);
}
console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv_recover_loop_01", response: "Recovered cleanly on retry", duration_seconds: 0.1 } }));
process.exit(0);
`
  );

  const core = createAgyCore({
    clusterDir: env.clusterDir,
    homeDir: env.tmpRoot,
    appDataDir: env.appDataDir,
    nodeId: "test-node",
    autoRecoverDelayMs: 50,
    stallTimeoutMs: 5000,
    enableOrphanReap: false,
  });

  try {
    // 1. Single crash recovers cleanly on attempt 2
    const events1 = [];
    core.onRunEvent((_run, ev) => events1.push(ev));
    const s1 = core.startChatTurn({ prompt: "Do work", workspace: env.tmpRoot });
    const done1 = await waitForCondition(() => events1.find((e) => e.type === "done"), 4000);
    assert.equal(done1.message.text, "Recovered cleanly on retry");
    assert.equal(Number(fs.readFileSync(counterFile, "utf8").trim()), 2);
    assert.equal(core.getSession(s1.sessionId).autoResumeAttempts.length, 1);

    // 2. Continuous crashes stop after AUTO_RESUME_MAX_ATTEMPTS (2) -> max 3 runs total (1 initial + 2 retries)
    fs.writeFileSync(counterFile, "0");
    fs.writeFileSync(modeFile, "always_crash");
    const s2 = core.startChatTurn({ prompt: "Always crash", workspace: env.tmpRoot });
    await waitForCondition(
      () => Number(fs.readFileSync(counterFile, "utf8").trim()) >= 3 && !core.getSession(s2.sessionId).running,
      4000
    );
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(Number(fs.readFileSync(counterFile, "utf8").trim()), 3);

    // 3. Non-retryable 401 does NOT auto-recover (stays at 1 run)
    fs.writeFileSync(counterFile, "0");
    fs.writeFileSync(modeFile, "unrecoverable");
    const s3 = core.startChatTurn({ prompt: "Fail auth", workspace: env.tmpRoot });
    await waitForCondition(
      () => Number(fs.readFileSync(counterFile, "utf8").trim()) === 1 && !core.getSession(s3.sessionId).running,
      4000
    );
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(Number(fs.readFileSync(counterFile, "utf8").trim()), 1);
  } finally {
    core.shutdown();
    fs.rmSync(env.tmpRoot, { recursive: true, force: true });
  }
});

test("graceful shutdown kills active child tree while preserving streaming status for restart recovery", async () => {
  const env = setupTmpEnv("agy-shutdown-");
  const pidFile = path.join(env.tmpRoot, "live.pid");
  writeMockAgy(
    env.agyPath,
    `
const fs = require("fs");
if (process.argv.includes("--version")) { console.log("agy 1.0.0-mock"); process.exit(0); }
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
console.log(JSON.stringify({ event: "init", conversation_id: "conv_shutdown_01", init: { model: "mock", cwd: process.cwd() } }));
console.log(JSON.stringify({ event: "step_update", step_update: { text_delta: "Working before restart..." } }));
setInterval(() => {}, 1000);
`
  );

  const core = createAgyCore({
    clusterDir: env.clusterDir,
    homeDir: env.tmpRoot,
    appDataDir: env.appDataDir,
    nodeId: "test-node",
    enableOrphanReap: false,
  });

  try {
    const events = [];
    core.onRunEvent((_run, ev) => events.push(ev));
    const started = core.startChatTurn({ prompt: "Long task interrupted by restart", workspace: env.tmpRoot });
    await waitForCondition(() => events.find((e) => e.type === "delta"));
    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.equal(isPidAlive(childPid), true);

    core.shutdown();
    await waitForCondition(() => !isPidAlive(childPid), 3000);

    // Persisted session must keep status:"streaming" so the next agent boot detects and resumes it
    const savedSessions = JSON.parse(fs.readFileSync(path.join(env.clusterDir, "agy-sessions.json"), "utf8"));
    const savedSess = savedSessions.find((s) => s.id === started.sessionId);
    assert.equal(savedSess.messages[1].status, "streaming");

    const core2 = createAgyCore({
      clusterDir: env.clusterDir,
      homeDir: env.tmpRoot,
      appDataDir: env.appDataDir,
      nodeId: "test-node",
      enableOrphanReap: false,
    });
    const resumed = [];
    const res = core2.resumeInterruptedSessions({ launcher: (args) => resumed.push(args) });
    assert.equal(res.resumed.length, 1);
    assert.equal(resumed[0].sessionId, started.sessionId);
    assert.match(resumed[0].prompt, /^\[Auto-resumed after Pocket Cloud agent restart\]/);
    core2.shutdown();
  } finally {
    core.shutdown();
    fs.rmSync(env.tmpRoot, { recursive: true, force: true });
  }
});

test("reapOrphanRuns kills only orphaned headless stream-json processes and spares interactive agy", async () => {
  const env = setupTmpEnv("agy-orphan-reap-");
  const killed = [];
  const fakeProcs = [
    { pid: 41001, pgid: 41001, args: "/tmp/u/.local/bin/agy --output-format stream-json --conversation conv_old_saved" },
    { pid: 41002, pgid: 41002, args: "/tmp/u/.local/bin/agy --output-format stream-json --conversation conv_target_99" },
    { pid: 41003, pgid: 41003, args: "agy --dangerously-skip-permissions" }, // Interactive terminal - MUST NOT REAP
    { pid: 41004, pgid: 41004, args: "/tmp/u/.local/bin/agy --output-format stream-json --conversation conv_unrelated" },
  ];
  fs.writeFileSync(
    path.join(env.clusterDir, "agy-active-runs.json"),
    JSON.stringify({ "run-old": { runId: "run-old", pid: 41001, pgid: 41001, conversationId: "conv_old_saved" } })
  );

  const core = createAgyCore({
    clusterDir: env.clusterDir,
    homeDir: env.tmpRoot,
    appDataDir: env.appDataDir,
    nodeId: "test-node",
    listProcessesImpl: () => fakeProcs,
    killPidImpl: ({ pid, signal }) => killed.push({ pid, signal }),
  });

  try {
    const res = core.reapOrphanRuns({ conversationId: "conv_target_99" });
    assert.deepEqual(
      res.reaped.map((r) => r.pid).sort((a, b) => a - b),
      [41001, 41002]
    );
    assert.deepEqual(
      killed.map((k) => k.pid).sort((a, b) => a - b),
      [41001, 41002]
    );
    assert.equal(killed.some((k) => k.pid === 41003 || k.pid === 41004), false);
  } finally {
    core.shutdown();
    fs.rmSync(env.tmpRoot, { recursive: true, force: true });
  }
});

test("same-session turns supersede cleanly and interactive recovery keeps push notifications enabled", async () => {
  const env = setupTmpEnv("agy-supersede-push-");
  const modeFile = path.join(env.tmpRoot, "turn-mode.txt");
  fs.writeFileSync(modeFile, "sleep");

  writeMockAgy(
    env.agyPath,
    `
const fs = require("fs");
if (process.argv.includes("--version")) { console.log("agy 1.0.0-mock"); process.exit(0); }
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
console.log(JSON.stringify({ event: "init", conversation_id: "conv_supersede_01", init: { model: "mock", cwd: process.cwd() } }));
if (mode === "sleep") {
  setInterval(() => {}, 1000);
} else {
  console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv_supersede_01", response: "Interactive reply ready", duration_seconds: 0.1 } }));
  process.exit(0);
}
`
  );

  const crypto = require("crypto");
  const testKeyPem = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" });
  const pushed = [];
  const core = createAgyCore({
    clusterDir: env.clusterDir,
    homeDir: env.tmpRoot,
    appDataDir: env.appDataDir,
    nodeId: "test-node",
    enableOrphanReap: false,
    apnsRequestImpl: async (opts) => {
      pushed.push({ path: opts.headers[":path"], body: JSON.parse(opts.body.toString("utf8")) });
      return { status: 200, headers: { "apns-id": "rec-1" }, body: "" };
    },
  });

  try {
    core.updatePushConfig({ enabled: true, mode: "all" });
    core.configureApns({ keyId: "APNSKEY001", teamId: "U899J24PB5", keyPem: testKeyPem });
    core.registerApnsDevice({ deviceId: "iphone-1", token: "a".repeat(64), environment: "production" });
    const events = [];
    core.onRunEvent((_run, ev) => events.push(ev));

    // Start first turn that hangs, then supersede with second turn on same session
    const s1 = core.startChatTurn({ prompt: "First turn", workspace: env.tmpRoot, source: "pocket-cloud-ui" });
    await waitForCondition(() => events.find((e) => e.runId === s1.runId && e.type === "init"));
    fs.writeFileSync(modeFile, "fast");
    const s2 = core.startChatTurn({ sessionId: s1.sessionId, prompt: "Second turn", workspace: env.tmpRoot, source: "auto-recover" });

    const cancelledEv = await waitForCondition(() => events.find((e) => e.runId === s1.runId && e.type === "cancelled"), 4000);
    assert.match(cancelledEv.error, /Superseded/);
    const doneEv = await waitForCondition(() => events.find((e) => e.runId === s2.runId && e.type === "done"), 4000);
    assert.equal(doneEv.message.text, "Interactive reply ready");

    // Interactive session recovery must still send APNs push notification
    await waitForCondition(() => pushed.length === 1, 3000);
    assert.equal(pushed[0].body.aps.category, "AGY_SESSION");

    // Background session (pocket-call) resuming via auto-recover must still suppress push
    const bgSess = core.createSession({ title: "Background Voice Call", workspace: env.tmpRoot, source: "pocket-call" });
    core.startChatTurn({ sessionId: bgSess.id, prompt: "Resume bg", workspace: env.tmpRoot, source: "auto-recover" });
    await waitForCondition(() => events.filter((e) => e.type === "done").length >= 2, 4000);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(pushed.length, 1);
  } finally {
    core.shutdown();
    fs.rmSync(env.tmpRoot, { recursive: true, force: true });
  }
});
