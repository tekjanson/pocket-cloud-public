"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createHarnessRegistry,
  createHarnessWarmPool,
  probeBinaryVersion,
  agyDriver,
  claudeDriver,
  codexDriver,
} = require("../index");
const { clearBinaryVersionCache, buildHarnessChildEnv } = require("../binary");
const { runAgyJsonPrompt } = require("../../ai-eval/judge");
const { createAgyCore } = require("../../../agent/agy-core");

function writeExec(filePath, scriptBody) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n"use strict";\n${scriptBody}\n`, { mode: 0o755 });
}

function waitForCondition(fn, timeoutMs = 5000, intervalMs = 20) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const val = fn();
        if (val) return resolve(val);
      } catch {}
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error(`Timed out after ${timeoutMs}ms`));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

test("registry resolves default agy, auto fallback, env overrides, and custom driver registration", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-reg-"));
  const claudeBin = path.join(tmpHome, ".local", "bin", "claude");
  const shimAgy = path.join(tmpHome, ".local", "bin", "agy");
  try {
    writeExec(claudeBin, "console.log('claude 1.2.3');");
    // Remote AGY shim must be ignored by agyDriver.resolveBinary
    fs.writeFileSync(shimAgy, "#!/bin/sh\n# POCKET_CLOUD_AGY_REMOTE_SHIM\nexit 0\n", { mode: 0o755 });

    const reg = createHarnessRegistry();
    // Default resolves to agy (never silently falls back unless 'auto')
    assert.equal(reg.resolveDriver(null, { homeDir: tmpHome, env: { PATH: "" } }).id, "agy");
    assert.equal(agyDriver.resolveBinary({ homeDir: tmpHome, env: { PATH: "" } }), null);

    // 'auto' selects first installed driver (claude) when agy is missing
    assert.equal(reg.resolveActiveId("auto", { homeDir: tmpHome, env: { PATH: "" } }), "claude");
    assert.equal(reg.resolveDriver("auto", { homeDir: tmpHome, env: { PATH: "" } }).id, "claude");

    // Env override selects requested harness
    assert.equal(
      reg.resolveDriver(null, { homeDir: tmpHome, env: { POCKET_CLOUD_HARNESS: "codex", PATH: "" } }).id,
      "codex"
    );

    // Register a custom driver
    reg.register({
      id: "custom",
      label: "Custom Harness",
      resolveBinary: () => ({ bin: "/bin/true", useShell: false }),
      buildChatArgs: ({ prompt }) => ["-p", prompt],
      createStreamParser: () => ({ parseLine: () => [] }),
    });
    assert.ok(reg.get("custom"));
    assert.equal(reg.resolveDriver("custom", { homeDir: tmpHome }).label, "Custom Harness");
    assert.throws(() => reg.register({ id: "auto", label: "bad" }), /Invalid harness driver id/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("claude driver builds CLI args, parses stream-json without duplicating text, and recovers transcripts", () => {
  const args = claudeDriver.buildChatArgs({
    prompt: "Fix bug",
    model: "opus",
    mode: "plan",
    conversationId: "sess_claude_1234",
    addDirs: [],
  });
  assert.deepEqual(args, [
    "-p",
    "Fix bug",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    "opus",
    "--resume",
    "sess_claude_1234",
    "--permission-mode",
    "plan",
  ]);

  const parser = claudeDriver.createStreamParser();
  const evs1 = parser.parseLine(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_claude_1234", model: "opus", cwd: "/tmp" }));
  assert.equal(evs1[0].type, "init");
  assert.equal(evs1[0].conversationId, "sess_claude_1234");

  const evs2 = parser.parseLine(JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } },
  }));
  assert.deepEqual(evs2, [{ type: "delta", text: "Hello " }]);

  // Assistant final message with text + tool_use should NOT duplicate already-streamed text
  const evs3 = parser.parseLine(JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "Hello " },
        { type: "tool_use", id: "tool_1", name: "Bash", input: { command: "ls" } },
      ],
    },
  }));
  assert.equal(evs3.length, 1);
  assert.equal(evs3[0].type, "tool");
  assert.equal(evs3[0].name, "Bash");
  assert.equal(evs3[0].state, "ACTIVE");

  const evs4 = parser.parseLine(JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "tool_1", is_error: false, content: "ok" }] },
  }));
  assert.equal(evs4[0].type, "tool");
  assert.equal(evs4[0].name, "Bash");
  assert.equal(evs4[0].state, "COMPLETED");

  const evs5 = parser.parseLine(JSON.stringify({
    type: "result",
    session_id: "sess_claude_1234",
    result: "Hello world",
    duration_ms: 1250,
    is_error: false,
  }));
  assert.equal(evs5[0].type, "result");
  assert.equal(evs5[0].durationSec, 1.25);
  assert.equal(evs5[0].response, "Hello world");

  // Transcript recovery from ~/.claude/projects/<proj>/<id>.jsonl
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "claude-tr-"));
  try {
    const trPath = path.join(tmpHome, ".claude", "projects", "demo", "sess_claude_1234.jsonl");
    fs.mkdirSync(path.dirname(trPath), { recursive: true });
    fs.writeFileSync(trPath, [
      JSON.stringify({ type: "user", timestamp: "2026-12-11T10:00:00.000Z", message: { content: "hi" } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-12-11T10:00:05.000Z", message: { content: [{ type: "text", text: "Recovered Claude answer" }] } }),
    ].join("\n") + "\n");
    const rec = claudeDriver.recoverTranscript({
      homeDir: tmpHome,
      conversationId: "sess_claude_1234",
      sinceIso: "2026-12-11T09:59:59.000Z",
    });
    assert.equal(rec.recovered, true);
    assert.equal(rec.text, "Recovered Claude answer");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("codex driver builds exec/resume/schema args, parses incremental deltas, and cleans up temp schema", async () => {
  const resumeArgs = codexDriver.buildChatArgs({
    prompt: "Continue",
    model: "o3",
    mode: "auto",
    conversationId: "thread_codex_99",
    images: [{ path: "/tmp/pic.png" }],
  });
  assert.deepEqual(resumeArgs, [
    "exec",
    "resume",
    "--json",
    "--model",
    "o3",
    "--dangerously-bypass-approvals-and-sandbox",
    "--image",
    "/tmp/pic.png",
    "thread_codex_99",
    "Continue",
  ]);

  const parser = codexDriver.createStreamParser();
  assert.equal(parser.parseLine(JSON.stringify({ type: "thread.started", thread_id: "thread_1" }))[0].conversationId, "thread_1");
  assert.deepEqual(parser.parseLine(JSON.stringify({ type: "item.updated", item: { id: "m1", type: "agent_message", text: "Hi " } })), [{ type: "delta", text: "Hi " }]);
  assert.deepEqual(parser.parseLine(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Hi there" } })), [{ type: "delta", text: "there" }]);
  const toolEv = parser.parseLine(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "npm test", exit_code: 0 } }))[0];
  assert.equal(toolEv.type, "tool");
  assert.equal(toolEv.state, "COMPLETED");
  const doneEv = parser.parseLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10 } }))[0];
  assert.equal(doneEv.type, "result");
  assert.equal(doneEv.response, "Hi there");

  // Test runAgyJsonPrompt with mock CODEX_BIN and ensure temp --output-schema file is removed
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-judge-"));
  const mockCodex = path.join(tmpDir, "codex");
  const schemaPathFile = path.join(tmpDir, "seen-schema-path.txt");
  const prevCodex = process.env.CODEX_BIN;
  try {
    writeExec(mockCodex, `
const fs = require("fs");
const idx = process.argv.indexOf("--output-schema");
if (idx >= 0) fs.writeFileSync(${JSON.stringify(schemaPathFile)}, process.argv[idx + 1]);
console.log(JSON.stringify({ type: "thread.started", thread_id: "th_judge_1" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: JSON.stringify({ winner: "A", reason: "better" }) } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`);
    process.env.CODEX_BIN = mockCodex;
    const res = await runAgyJsonPrompt({
      prompt: "Pick winner",
      model: "o4-mini",
      jsonSchema: JSON.stringify({ type: "object" }),
      harness: "codex",
    });
    assert.equal(res.ok, true);
    assert.equal(res.harness, "codex");
    assert.deepEqual(res.data, { winner: "A", reason: "better" });
    const seenSchema = fs.readFileSync(schemaPathFile, "utf8");
    assert.equal(fs.existsSync(seenSchema), false);
  } finally {
    if (prevCodex === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevCodex;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createHarnessWarmPool supports hot-swap between agy, claude warm workers, and codex per-turn fallback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-pool-"));
  const mockAgy = path.join(tmpDir, "agy");
  const mockClaude = path.join(tmpDir, "claude");
  const mockCodex = path.join(tmpDir, "codex");
  const prevAgy = process.env.AGY_BIN;
  const prevClaude = process.env.CLAUDE_BIN;
  const prevCodex = process.env.CODEX_BIN;

  try {
    writeExec(mockAgy, `
const readline = require("readline");
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "agy_warm_1" }) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { text_delta: "AGY:" } }) + "\\n");
  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: "agy_warm_1", response: "AGY:" + msg.message.content } }) + "\\n");
});
`);
    writeExec(mockClaude, `
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "claude_warm_1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "CLAUDE:" } } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", session_id: "claude_warm_1", result: "CLAUDE:" + msg.message.content, duration_ms: 50, is_error: false }) + "\\n");
});
`);
    writeExec(mockCodex, `
const prompt = process.argv[process.argv.length - 1];
const isResume = process.argv.includes("resume");
console.log(JSON.stringify({ type: "thread.started", thread_id: "codex_th_1" }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: (isResume ? "CODEX_R:" : "CODEX:") + prompt } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`);

    process.env.AGY_BIN = mockAgy;
    process.env.CLAUDE_BIN = mockClaude;
    process.env.CODEX_BIN = mockCodex;

    const pool = createHarnessWarmPool({ homeDir: tmpDir, cwd: tmpDir });
    const r1 = await pool.runTurn({ key: "voice-1", model: "gemini-4-hydrogen-low", prompt: "one" });
    assert.equal(r1.harnessId, "agy");
    assert.equal(r1.text, "AGY:one");

    assert.equal(pool.setHarness("claude"), "claude");
    const r2 = await pool.runTurn({ key: "voice-1", model: "sonnet", prompt: "two" });
    assert.equal(r2.harnessId, "claude");
    assert.equal(r2.conversationId, "claude_warm_1");
    assert.equal(r2.text, "CLAUDE:two");

    assert.equal(pool.setHarness("codex"), "codex");
    const r3 = await pool.runTurn({ key: "voice-1", model: "o4-mini", prompt: "three" });
    assert.equal(r3.harnessId, "codex");
    assert.equal(r3.conversationId, "codex_th_1");
    assert.equal(r3.text, "CODEX:three");

    const r4 = await pool.runTurn({ key: "voice-1", model: "o4-mini", prompt: "four" });
    assert.equal(r4.text, "CODEX_R:four");
    pool.close();
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgy;
    if (prevClaude === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = prevClaude;
    if (prevCodex === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prevCodex;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createAgyCore hot-swaps harnesses at runtime while pinning legacy sessions to their original harness", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-core-swap-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  const repoDir = path.join(tmpRoot, "Documents", "Code", "demo-proj");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(clusterDir, { recursive: true });

  const mockAgy = path.join(tmpRoot, "bin", "agy");
  const mockClaude = path.join(tmpRoot, "bin", "claude");
  const prevAgy = process.env.AGY_BIN;
  const prevClaude = process.env.CLAUDE_BIN;

  try {
    writeExec(mockAgy, `
if (process.argv.includes("--version")) { console.log("agy 1.9.0"); process.exit(0); }
const pArg = process.argv.find((a) => a.startsWith("-p=")) || "";
const isResume = process.argv.includes("--conversation");
console.log(JSON.stringify({ event: "init", conversation_id: "conv_agy_001", init: { model: "mock-agy" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { text_delta: (isResume ? "AGY_RESUME:" : "AGY_NEW:") + pArg.slice(3) } }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv_agy_001", duration_seconds: 0.1 } }));
`);
    writeExec(mockClaude, `
if (process.argv.includes("--version")) { console.log("claude 2.1.0"); process.exit(0); }
const pIdx = process.argv.indexOf("-p");
const prompt = pIdx >= 0 ? process.argv[pIdx + 1] : "";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_claude_001", model: "sonnet" }));
console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "CLAUDE:" + prompt } } }));
console.log(JSON.stringify({ type: "result", session_id: "sess_claude_001", result: "CLAUDE:" + prompt, duration_ms: 40, is_error: false }));
`);

    process.env.AGY_BIN = mockAgy;
    process.env.CLAUDE_BIN = mockClaude;

    const core = createAgyCore({
      clusterDir,
      homeDir: tmpRoot,
      nodeId: "workstation-1",
      log: () => {},
      enableOrphanReap: false,
    });

    assert.equal(core.getInfo().harness.id, "agy");
    const run1 = core.startChatTurn({ prompt: "hello agy", workspace: "demo-proj" });
    await waitForCondition(() => {
      const s = core.getSession(run1.sessionId);
      return s && s.messages[1] && s.messages[1].status === "done";
    });
    const agySess = core.getSession(run1.sessionId);
    assert.equal(agySess.harness, "agy");
    assert.equal(agySess.conversationId, "conv_agy_001");
    assert.equal(agySess.messages[1].text, "AGY_NEW:hello agy");

    // Hot-swap to Claude Code CLI
    const swapRes = core.setActiveHarness("claude");
    assert.equal(swapRes.ok, true);
    assert.equal(swapRes.resolvedHarness, "claude");
    assert.equal(core.getInfo().harness.id, "claude");
    assert.equal(core.getInfo().defaultModel, "sonnet");

    const mods = await core.listModels(true);
    assert.equal(mods.harness, "claude");
    assert.ok(mods.models.some((m) => m.id === "sonnet"));

    const usage = await core.getUsage(true);
    assert.equal(usage.ok, true);
    assert.equal(usage.supported, false);

    // New chat runs on Claude
    const run2 = core.startChatTurn({ prompt: "hello claude", workspace: "demo-proj" });
    await waitForCondition(() => {
      const s = core.getSession(run2.sessionId);
      return s && s.messages[1] && s.messages[1].status === "done";
    });
    const claudeSess = core.getSession(run2.sessionId);
    assert.equal(claudeSess.harness, "claude");
    assert.equal(claudeSess.conversationId, "sess_claude_001");
    assert.equal(claudeSess.messages[1].text, "CLAUDE:hello claude");

    // Resuming the legacy AGY session stays pinned to AGY rather than passing conv_agy_001 to Claude
    const run3 = core.startChatTurn({ sessionId: run1.sessionId, prompt: "follow up agy" });
    await waitForCondition(() => {
      const s = core.getSession(run3.sessionId);
      return s && s.messages[3] && s.messages[3].status === "done";
    });
    const agyResumed = core.getSession(run1.sessionId);
    assert.equal(agyResumed.messages[3].text, "AGY_RESUME:follow up agy");

    // Hot-swap back to AGY
    const back = core.setActiveHarness("agy");
    assert.equal(back.ok, true);
    assert.equal(core.getInfo().harness.id, "agy");
    core.shutdown();
  } finally {
    if (prevAgy === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevAgy;
    if (prevClaude === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = prevClaude;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("probeBinaryVersion caches version results and invalidates on binary file change", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "harness-ver-cache-"));
  const countFile = path.join(tmpRoot, "count.txt");
  const binPath = path.join(tmpRoot, "mock-cli");
  try {
    clearBinaryVersionCache();
    writeExec(
      binPath,
      `
const fs = require("fs");
const countPath = ${JSON.stringify(countFile)};
const n = (fs.existsSync(countPath) ? parseInt(fs.readFileSync(countPath, "utf8"), 10) : 0) + 1;
fs.writeFileSync(countPath, String(n));
console.log("mock-cli 1.2.3");
`
    );

    assert.equal(probeBinaryVersion({ bin: binPath }), "1.2.3");
    assert.equal(probeBinaryVersion({ bin: binPath }), "1.2.3");
    assert.equal(fs.readFileSync(countFile, "utf8"), "1");

    // Modify file size/contents to invalidate stat signature
    writeExec(
      binPath,
      `
const fs = require("fs");
const countPath = ${JSON.stringify(countFile)};
const n = (fs.existsSync(countPath) ? parseInt(fs.readFileSync(countPath, "utf8"), 10) : 0) + 1;
fs.writeFileSync(countPath, String(n));
console.log("mock-cli 2.0.0-updated");
`
    );

    assert.equal(probeBinaryVersion({ bin: binPath }), "2.0.0-updated");
    assert.equal(fs.readFileSync(countFile, "utf8"), "2");
  } finally {
    clearBinaryVersionCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("model-tiers: defaults, override file, and buildJsonPromptArgs effort handling", () => {
  const harness = require("../index");
  const tmpCluster = fs.mkdtempSync(path.join(os.tmpdir(), "harness-tiers-"));
  try {
    const def = harness.getModelTiers({ clusterDir: tmpCluster });
    assert.equal(def.chat, "gemini-pro-orchestrator-neon");
    assert.equal(def.fast, "gemini-helium-low");
    assert.equal(def.balanced, "gemini-helium-medium");
    assert.equal(def.json, "gemini-helium-high");
    assert.equal(def.judge, "gemini-4-neon-high");
    assert.equal(def.orchestratorExecutor, "gemini-helium-high");
    assert.equal(harness.isLegacyFastModel("gemini-4-hydrogen-low"), true);
    assert.equal(harness.isLegacyFastModel("gemini-helium-low"), false);
    assert.equal(harness.isFastGeminiModel("gemini-helium-high"), true);

    fs.writeFileSync(
      path.join(tmpCluster, "agy-model-tiers.json"),
      JSON.stringify({ fast: "gemini-helium-medium", bogusKey: "ignored" })
    );
    const over = harness.getModelTiers({ clusterDir: tmpCluster });
    assert.equal(over.fast, "gemini-helium-medium");
    assert.equal(over.bogusKey, undefined);

    const suffixed = harness.agyDriver.buildJsonPromptArgs({
      prompt: "hi",
      model: "gemini-helium-high",
      effort: "low",
    });
    assert.ok(!suffixed.args.includes("--effort"), "effort suffix in model ID should not be downgraded by --effort");

    const plain = harness.agyDriver.buildJsonPromptArgs({
      prompt: "hi",
      model: "gemini-custom",
      effort: "high",
    });
    const idx = plain.args.indexOf("--effort");
    assert.ok(idx >= 0 && plain.args[idx + 1] === "high");
  } finally {
    fs.rmSync(tmpCluster, { recursive: true, force: true });
  }
});

test("rolling-update: compareSemver, checkRollingStatus drift/new models, and applyRuntimeSync preserves settings", async () => {
  const { compareSemver, checkRollingStatus, applyRuntimeSync } = require("../rolling-update");
  assert.equal(compareSemver("1.5.30", "1.6.1"), -1);
  assert.equal(compareSemver("1.7.0", "1.6.1"), 1);
  assert.equal(compareSemver("1.6.1", "1.6.1"), 0);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-roll-home-"));
  const tmpCluster = path.join(tmpHome, ".cluster");
  const settingsDir = path.join(tmpHome, ".gemini", "antigravity-cli");
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.mkdirSync(path.join(tmpCluster, "data", "user-twin"), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, "apps", "even-caster"), { recursive: true });

  fs.writeFileSync(
    path.join(settingsDir, "settings.json"),
    JSON.stringify({ model: "Orchestrator (Neon)", trustedWorkspaces: ["/repo"], permissions: { allow: ["command(grep)"] } }, null, 2)
  );
  fs.writeFileSync(path.join(tmpCluster, "guardian-config.json"), JSON.stringify({ model: "gemini-4-hydrogen-low" }));
  fs.writeFileSync(path.join(tmpCluster, "data", "user-twin", "config.json"), JSON.stringify({ agyModel: "claude-sonnet-5-5-low" }));
  fs.writeFileSync(path.join(tmpHome, "apps", "even-caster", ".env"), "PORT=4100\nHUD_INGEST_MODEL=gemini-4-hydrogen-low\n");

  const mockRunCmd = async (_bin, args) => {
    if (args[0] === "--version") return { ok: true, stdout: "1.6.1\n", stderr: "" };
    if (args[0] === "models") {
      return {
        ok: true,
        stdout: [
          "Fetching available models...",
          "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
          "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
          "gemini-4-neon-high\tGemini Neon (High)",
          "gemini-helium-high\tGemini Helium (High)",
          "gemini-helium-medium\tGemini Helium (Medium)",
          "gemini-helium-low\tGemini Helium (Low)",
          "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
          "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
          "gemini-future-ultra\tGemini Future Ultra",
        ].join("\n"),
        stderr: "",
      };
    }
    return { ok: true, stdout: "", stderr: "" };
  };
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({
      latest: {
        cli: { version: "1.5.30", date: "2026-12-12" },
        models: { version: "gemini-helium", date: "2026-12-18" },
      },
    }),
  });

  try {
    const st1 = await checkRollingStatus({
      homeDir: tmpHome,
      clusterDir: tmpCluster,
      runCmd: mockRunCmd,
      fetchFn: mockFetch,
    });
    assert.equal(st1.cliUpdateAvailable, false);
    assert.equal(st1.newModelRelease, false);
    assert.ok(st1.newModels.some((m) => m.id === "gemini-future-ultra"));
    assert.equal(st1.configDrift.length, 5);
    assert.equal(st1.needsUpdate, true);

    const st1Repeat = await checkRollingStatus({
      homeDir: tmpHome,
      clusterDir: tmpCluster,
      runCmd: mockRunCmd,
      fetchFn: mockFetch,
    });
    assert.equal(st1.changeFingerprint, st1Repeat.changeFingerprint);

    const syncRes = await applyRuntimeSync({
      homeDir: tmpHome,
      clusterDir: tmpCluster,
      updateCli: false,
      runCmd: mockRunCmd,
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.updated.length, 4);

    const savedSettings = JSON.parse(fs.readFileSync(path.join(settingsDir, "settings.json"), "utf8"));
    assert.equal(savedSettings.model, "Orchestrator (Neon)");
    assert.deepEqual(savedSettings.trustedWorkspaces, ["/repo"]);
    assert.equal(savedSettings.orchestrator.planner, "gemini-4-neon-high");
    assert.equal(savedSettings.orchestrator.executor, "gemini-helium-high");

    const savedGuardian = JSON.parse(fs.readFileSync(path.join(tmpCluster, "guardian-config.json"), "utf8"));
    assert.equal(savedGuardian.model, "gemini-helium-medium");

    const savedTwin = JSON.parse(fs.readFileSync(path.join(tmpCluster, "data", "user-twin", "config.json"), "utf8"));
    assert.equal(savedTwin.agyModel, "gemini-helium-high");

    const savedEnv = fs.readFileSync(path.join(tmpHome, "apps", "even-caster", ".env"), "utf8");
    assert.ok(savedEnv.includes("HUD_INGEST_MODEL=gemini-helium-low"));

    const st2 = await checkRollingStatus({
      homeDir: tmpHome,
      clusterDir: tmpCluster,
      runCmd: mockRunCmd,
      fetchFn: mockFetch,
    });
    assert.equal(st2.configDrift.length, 0);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("buildHarnessChildEnv disables DBUS autolaunch on Termux while preserving explicit address", () => {
  const termuxEnv = buildHarnessChildEnv({
    homeDir: "/data/data/com.termux/files/home",
    baseEnv: { TERMUX_VERSION: "0.118.3", PREFIX: "/data/data/com.termux/files/usr", PATH: "/usr/bin" },
  });
  assert.equal(termuxEnv.DBUS_SESSION_BUS_ADDRESS, "disabled:");

  const prefixOnlyEnv = buildHarnessChildEnv({
    homeDir: "/tmp/home",
    baseEnv: { PREFIX: "/data/data/com.termux/files/usr", PATH: "/usr/bin" },
  });
  assert.equal(prefixOnlyEnv.DBUS_SESSION_BUS_ADDRESS, "disabled:");

  const explicitEnv = buildHarnessChildEnv({
    homeDir: "/data/data/com.termux/files/home",
    baseEnv: {
      TERMUX_VERSION: "0.118.3",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      PATH: "/usr/bin",
    },
  });
  assert.equal(explicitEnv.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/bus");
});
