"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  resolveExecutable,
  buildHarnessChildEnv,
  probeBinaryVersion,
  parseJsonLoose,
  summarizeToolParams,
  extractStepProgressFromTool,
} = require("../binary");

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

const DEFAULT_MODELS = [
  { id: "sonnet", label: "Claude Sonnet (Default)" },
  { id: "opus", label: "Claude Opus" },
  { id: "haiku", label: "Claude Haiku (Fast)" },
];

function resolveBinary({ homeDir = os.homedir(), env = process.env } = {}) {
  return resolveExecutable({
    envVar: "CLAUDE_BIN",
    binaryNames: ["claude"],
    homeDir,
    env,
    skipRemoteAgyShim: false,
  });
}

function buildChildEnv({ homeDir = os.homedir(), baseEnv = process.env, clusterRepoRoot = null } = {}) {
  return buildHarnessChildEnv({ homeDir, harnessId: "claude", baseEnv, clusterRepoRoot });
}

function getVersion({ homeDir = os.homedir(), env = process.env, resolved = null } = {}) {
  const binRes = resolved || resolveBinary({ homeDir, env });
  if (!binRes) return null;
  return probeBinaryVersion(binRes, {
    args: ["--version"],
    env: buildChildEnv({ homeDir, baseEnv: env }),
  });
}

function getDefaultModel() {
  return process.env.CLAUDE_MODEL || "sonnet";
}

function listModels() {
  return Promise.resolve({
    ok: true,
    defaultModel: getDefaultModel(),
    models: DEFAULT_MODELS,
    fallback: true,
  });
}

function fetchUsage() {
  return Promise.resolve({
    ok: true,
    supported: false,
    description: "Usage quotas are not reported by Claude Code CLI",
    groups: [],
    summary: null,
    rawText: "",
  });
}

function buildChatArgs({
  prompt,
  model = getDefaultModel(),
  mode = "auto",
  conversationId = null,
  addDirs = [],
} = {}) {
  const args = [
    "-p",
    String(prompt || ""),
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    String(model || getDefaultModel()).trim(),
  ];
  if (conversationId) {
    args.push("--resume", String(conversationId));
  }
  if (mode === "plan") {
    args.push("--permission-mode", "plan");
  } else if (mode === "auto") {
    args.push("--dangerously-skip-permissions");
  }
  for (const dir of addDirs || []) {
    if (dir && fs.existsSync(dir)) {
      args.push("--add-dir", dir);
    }
  }
  return args;
}

function buildOneShotArgs(opts = {}) {
  return buildChatArgs(opts);
}

function buildWarmWorkerArgs({
  model = getDefaultModel(),
  conversationId = "",
  addDirs = [],
} = {}) {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    String(model || getDefaultModel()).trim(),
    "--dangerously-skip-permissions",
  ];
  for (const dir of addDirs || []) {
    if (dir && fs.existsSync(dir)) {
      args.push("--add-dir", dir);
    }
  }
  if (conversationId) {
    args.push("--resume", String(conversationId));
  }
  return args;
}

function formatWarmUserMessage(promptText) {
  return JSON.stringify({
    type: "user",
    message: { role: "user", content: String(promptText || "") },
  });
}

function buildJsonPromptArgs({
  prompt,
  model = getDefaultModel(),
  jsonSchema = null,
  mode = "plan",
} = {}) {
  const args = [
    "-p",
    String(prompt || ""),
    "--output-format",
    "json",
    "--model",
    String(model || getDefaultModel()).trim(),
    "--permission-mode",
    mode === "plan" ? "plan" : "default",
  ];
  if (jsonSchema) {
    args.push("--json-schema", typeof jsonSchema === "string" ? jsonSchema : JSON.stringify(jsonSchema));
  }
  return { args, cleanup: null };
}

function parseJsonPromptOutput(rawStdout) {
  const outer = parseJsonLoose(rawStdout);
  if (outer && outer.structured_output && typeof outer.structured_output === "object") {
    return {
      data: outer.structured_output,
      error: outer.is_error ? (outer.result || "Claude CLI error") : null,
    };
  }
  const responseText = outer && typeof outer.result === "string" ? outer.result : rawStdout;
  const parsed = parseJsonLoose(responseText);
  return {
    data: parsed,
    error: outer && outer.is_error ? (outer.result || "Claude CLI error") : null,
  };
}

function formatImagesPromptHint(images = [], { style = "chat" } = {}) {
  if (!Array.isArray(images) || !images.length) return "";
  if (style === "compiled") {
    const imgLines = images
      .map((img, i) => `Image ${i + 1} (${img.name || img.fileName || "frame"}): ${img.path || img.diskPath}`)
      .join("\n");
    return `[Attached images — use your Read tool to inspect these local image files directly before answering]\n${imgLines}`;
  }
  const refs = images.map((img) => `- [${img.name || "image"}](file://${img.path})`).join("\n");
  return [
    `Attached image${images.length > 1 ? "s" : ""}:`,
    refs,
    `(Please use your Read tool to inspect the image file${images.length > 1 ? "s" : ""} to understand and answer the user's request.)`,
  ].join("\n");
}

function createStreamParser() {
  let streamedDelta = false;
  let streamedThinking = false;
  const toolNamesById = new Map();

  return {
    parseLine(rawLine) {
      const line = String(rawLine || "").trim();
      if (!line) return [];
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return [{ type: "notice", text: line }];
      }

      if (ev.type === "system" && ev.subtype === "init") {
        return [{
          type: "init",
          conversationId: ev.session_id ? String(ev.session_id) : null,
          model: ev.model || null,
          cwd: ev.cwd || null,
        }];
      }

      if (ev.type === "stream_event") {
        const inner = ev.event && typeof ev.event === "object" ? ev.event : ev;
        const events = [];
        if (ev.session_id) {
          events.push({ type: "meta", conversationId: String(ev.session_id) });
        }
        if (inner.type === "content_block_delta" && inner.delta) {
          if (inner.delta.type === "text_delta" && typeof inner.delta.text === "string" && inner.delta.text.length > 0) {
            streamedDelta = true;
            events.push({ type: "delta", text: inner.delta.text });
          } else if (
            inner.delta.type === "thinking_delta" &&
            typeof inner.delta.thinking === "string" &&
            inner.delta.thinking.length > 0
          ) {
            streamedThinking = true;
            events.push({ type: "thinking", text: inner.delta.thinking });
          }
        }
        return events;
      }

      if (ev.type === "assistant") {
        const events = [];
        if (ev.session_id) {
          events.push({ type: "meta", conversationId: String(ev.session_id) });
        }
        const content = ev.message && Array.isArray(ev.message.content) ? ev.message.content : [];
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "tool_use" && block.name) {
            if (block.id) toolNamesById.set(String(block.id), block.name);
            events.push({
              type: "tool",
              stepIndex: block.id ? String(block.id) : null,
              name: block.name,
              state: "ACTIVE",
              params: summarizeToolParams(block.input) || "",
              error: null,
            });
            const stepProgress = extractStepProgressFromTool(block.name, block.input);
            if (stepProgress) {
              events.push({
                type: "progress",
                ...stepProgress,
                source: block.name,
              });
            }
          } else if (block.type === "thinking" && !streamedThinking && typeof block.thinking === "string" && block.thinking) {
            events.push({ type: "thinking", text: block.thinking });
          } else if (block.type === "text" && !streamedDelta && typeof block.text === "string" && block.text) {
            events.push({ type: "delta", text: block.text });
          }
        }
        streamedDelta = false;
        streamedThinking = false;
        return events;
      }

      if (ev.type === "user") {
        const events = [];
        const content = ev.message && Array.isArray(ev.message.content) ? ev.message.content : [];
        for (const block of content) {
          if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
          const id = block.tool_use_id ? String(block.tool_use_id) : null;
          const name = (id && toolNamesById.get(id)) || "tool";
          const isErr = Boolean(block.is_error);
          let errMsg = null;
          if (isErr) {
            errMsg = typeof block.content === "string"
              ? block.content.slice(0, 200)
              : "Tool execution error";
          }
          events.push({
            type: "tool",
            stepIndex: id,
            name,
            state: isErr ? "ERROR" : "COMPLETED",
            params: "",
            error: errMsg,
          });
        }
        return events;
      }

      if (ev.type === "result") {
        streamedDelta = false;
        streamedThinking = false;
        const isError = Boolean(ev.is_error);
        const errText = isError
          ? (Array.isArray(ev.errors) && ev.errors.length ? ev.errors.join("; ") : ev.result || "Claude CLI error")
          : null;
        return [{
          type: "result",
          conversationId: ev.session_id ? String(ev.session_id) : null,
          response: typeof ev.result === "string" ? ev.result : "",
          durationSec: typeof ev.duration_ms === "number" ? Number((ev.duration_ms / 1000).toFixed(2)) : null,
          usage: ev.usage || null,
          deniedError: null,
          isError,
          error: errText,
        }];
      }

      return [];
    },
  };
}

function recoverTranscript({ homeDir = null, conversationId, sinceIso = null } = {}) {
  const empty = { recovered: false, text: "", stepIndex: null, createdAt: null, lastActivityMs: 0 };
  const convId = String(conversationId || "").trim();
  if (!SAFE_SESSION_ID_RE.test(convId)) return empty;
  const projectsDir = path.join(homeDir || os.homedir() || "/tmp", ".claude", "projects");
  if (!fs.existsSync(projectsDir)) return empty;

  let transcriptPath = null;
  try {
    for (const ent of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const candidate = path.join(projectsDir, ent.name, `${convId}.jsonl`);
      if (fs.existsSync(candidate)) {
        transcriptPath = candidate;
        break;
      }
    }
  } catch {
    return empty;
  }
  if (!transcriptPath) return empty;

  let raw = "";
  let lastActivityMs = 0;
  try {
    const st = fs.statSync(transcriptPath);
    if (Number.isFinite(st.mtimeMs)) lastActivityMs = Math.max(lastActivityMs, st.mtimeMs);
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return empty;
  }

  const sinceMs = sinceIso ? Date.parse(sinceIso) : NaN;
  const hasWindow = Number.isFinite(sinceMs);
  const assistantEntries = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const ts = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
    if (Number.isFinite(ts) && ts > lastActivityMs) lastActivityMs = ts;
    if (hasWindow && (!Number.isFinite(ts) || ts < sinceMs - 2000)) continue;
    if (entry.type === "assistant" && entry.message && Array.isArray(entry.message.content)) {
      assistantEntries.push(entry);
    }
  }
  if (!assistantEntries.length) return { ...empty, lastActivityMs };

  const latest = assistantEntries[assistantEntries.length - 1];
  const content = latest.message.content;
  const hasToolUse = content.some((b) => b && b.type === "tool_use");
  const text = content
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("")
    .trim();
  if (!hasToolUse && text.length > 0) {
    return {
      recovered: true,
      text,
      stepIndex: null,
      createdAt: latest.timestamp || null,
      lastActivityMs,
    };
  }
  return { ...empty, lastActivityMs };
}

function matchOrphanProcess(procArgs, { conversationId = "" } = {}) {
  const args = String(procArgs || "");
  const isHeadlessWorker = args.includes("--output-format") && args.includes("stream-json");
  const targetConv = String(conversationId || "").trim();
  const matchesConversation = Boolean(targetConv && args.includes("--resume") && args.includes(targetConv));
  return { isHeadlessWorker, matchesConversation };
}

const claudeDriver = {
  id: "claude",
  label: "Claude Code CLI",
  envBinVar: "CLAUDE_BIN",
  binaryNames: ["claude"],
  get defaultModel() {
    return getDefaultModel();
  },
  defaultModels: DEFAULT_MODELS,
  capabilities: {
    warmPool: true,
    warmWorkerWaitsForInit: false,
    quotaUsage: false,
    dynamicModels: false,
    transcriptRecovery: true,
    jsonSchema: true,
    planMode: true,
    imageMode: "add-dir",
  },
  resolveBinary,
  buildChildEnv,
  getVersion,
  listModels,
  fetchUsage,
  recoverTranscript,
  buildChatArgs,
  buildOneShotArgs,
  buildWarmWorkerArgs,
  formatWarmUserMessage,
  buildJsonPromptArgs,
  parseJsonPromptOutput,
  formatImagesPromptHint,
  createStreamParser,
  matchOrphanProcess,
};

module.exports = {
  claudeDriver,
  DEFAULT_MODELS,
};
