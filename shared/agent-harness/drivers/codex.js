"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  resolveExecutable,
  buildHarnessChildEnv,
  probeBinaryVersion,
  parseJsonLoose,
  summarizeToolParams,
} = require("../binary");

const DEFAULT_MODELS = [
  { id: "o4-mini", label: "o4-mini (Fast)" },
  { id: "o3", label: "o3 (Reasoning)" },
  { id: "gpt-5-codex", label: "GPT-5 Codex" },
  { id: "gpt-4.1", label: "GPT-4.1" },
];

function resolveBinary({ homeDir = os.homedir(), env = process.env } = {}) {
  return resolveExecutable({
    envVar: "CODEX_BIN",
    binaryNames: ["codex"],
    homeDir,
    env,
    skipRemoteAgyShim: false,
  });
}

function buildChildEnv({ homeDir = os.homedir(), baseEnv = process.env, clusterRepoRoot = null } = {}) {
  return buildHarnessChildEnv({ homeDir, harnessId: "codex", baseEnv, clusterRepoRoot });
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
  return process.env.CODEX_MODEL || "o4-mini";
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
    description: "Usage quotas are not reported by OpenAI Codex CLI",
    groups: [],
    summary: null,
    rawText: "",
  });
}

function modeToCodexFlags(mode) {
  if (mode === "auto") return ["--dangerously-bypass-approvals-and-sandbox"];
  if (mode === "plan") return ["--sandbox", "read-only"];
  return ["--full-auto"];
}

function buildChatArgs({
  prompt,
  model = getDefaultModel(),
  mode = "auto",
  conversationId = null,
  images = [],
} = {}) {
  const effectiveModel = String(model || getDefaultModel()).trim();
  const modeFlags = modeToCodexFlags(mode);
  const imageFlags = [];
  for (const img of images || []) {
    const imgPath = img && (img.path || img.diskPath);
    if (imgPath) {
      imageFlags.push("--image", String(imgPath));
    }
  }
  if (conversationId) {
    return [
      "exec",
      "resume",
      "--json",
      "--model",
      effectiveModel,
      ...modeFlags,
      ...imageFlags,
      String(conversationId),
      String(prompt || ""),
    ];
  }
  return [
    "exec",
    "--json",
    "--model",
    effectiveModel,
    ...modeFlags,
    ...imageFlags,
    String(prompt || ""),
  ];
}

function buildOneShotArgs(opts = {}) {
  return buildChatArgs(opts);
}

function buildWarmWorkerArgs(opts = {}) {
  return buildChatArgs(opts);
}

function formatWarmUserMessage(promptText) {
  return String(promptText || "");
}

function buildJsonPromptArgs({
  prompt,
  model = getDefaultModel(),
  jsonSchema = null,
} = {}) {
  const args = [
    "exec",
    "--json",
    "--model",
    String(model || getDefaultModel()).trim(),
    "--sandbox",
    "read-only",
  ];
  let schemaPath = null;
  if (jsonSchema) {
    schemaPath = path.join(
      os.tmpdir(),
      `pocket-cloud-codex-schema-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`
    );
    const schemaText = typeof jsonSchema === "string" ? jsonSchema : JSON.stringify(jsonSchema);
    fs.writeFileSync(schemaPath, schemaText, "utf8");
    args.push("--output-schema", schemaPath);
  }
  args.push(String(prompt || ""));
  const cleanup = schemaPath
    ? () => {
        try { fs.rmSync(schemaPath, { force: true }); } catch {}
      }
    : null;
  return { args, cleanup };
}

function parseJsonPromptOutput(rawStdout) {
  let lastMessage = "";
  let errorMsg = null;
  for (const rawLine of String(rawStdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.item && ev.item.type === "agent_message" && typeof ev.item.text === "string") {
        lastMessage = ev.item.text;
      } else if (ev.type === "turn.failed" || ev.type === "error") {
        errorMsg = (ev.error && ev.error.message) || ev.message || "Codex CLI error";
      }
    } catch {}
  }
  const parsed = parseJsonLoose(lastMessage || rawStdout);
  return {
    data: parsed,
    error: errorMsg,
  };
}

function formatImagesPromptHint(images = [], { style = "chat" } = {}) {
  if (!Array.isArray(images) || !images.length) return "";
  if (style === "compiled") {
    const imgLines = images
      .map((img, i) => `Image ${i + 1} (${img.name || img.fileName || "frame"}): ${img.path || img.diskPath}`)
      .join("\n");
    return `[Attached images via --image]\n${imgLines}`;
  }
  const refs = images.map((img) => `- ${img.name || "image"} (${img.path})`).join("\n");
  return `Attached image${images.length > 1 ? "s" : ""} (passed via --image):\n${refs}`;
}

function createStreamParser() {
  const agentTextById = new Map();
  const reasoningTextById = new Map();
  let lastResponse = "";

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

      if (ev.type === "thread.started") {
        return [{
          type: "init",
          conversationId: ev.thread_id ? String(ev.thread_id) : null,
          model: ev.model || null,
          cwd: ev.cwd || null,
        }];
      }

      if (ev.type === "item.started" || ev.type === "item.updated" || ev.type === "item.completed") {
        const item = ev.item && typeof ev.item === "object" ? ev.item : {};
        const itemId = item.id ? String(item.id) : `${item.type || "item"}`;
        const isCompleted = ev.type === "item.completed";

        if (item.type === "agent_message" && typeof item.text === "string") {
          const prev = agentTextById.get(itemId) || "";
          let delta = "";
          if (item.text.startsWith(prev)) {
            delta = item.text.slice(prev.length);
          } else if (item.text !== prev) {
            delta = item.text;
          }
          agentTextById.set(itemId, item.text);
          lastResponse = item.text;
          return delta ? [{ type: "delta", text: delta }] : [];
        }

        if (item.type === "reasoning" && typeof item.text === "string") {
          const prev = reasoningTextById.get(itemId) || "";
          const delta = item.text.startsWith(prev) ? item.text.slice(prev.length) : item.text;
          reasoningTextById.set(itemId, item.text);
          return delta ? [{ type: "thinking", text: delta }] : [];
        }

        if (item.type === "command_execution") {
          const failed = isCompleted && item.exit_code != null && Number(item.exit_code) !== 0;
          return [{
            type: "tool",
            stepIndex: itemId,
            name: "bash",
            state: isCompleted ? (failed ? "ERROR" : "COMPLETED") : "ACTIVE",
            params: summarizeToolParams({ command: item.command || "" }),
            error: failed ? `Exit code ${item.exit_code}` : null,
          }];
        }

        if (item.type === "mcp_tool_call") {
          const failed = isCompleted && (item.status === "failed" || Boolean(item.error));
          return [{
            type: "tool",
            stepIndex: itemId,
            name: item.tool || item.server || "mcp_tool",
            state: isCompleted ? (failed ? "ERROR" : "COMPLETED") : "ACTIVE",
            params: summarizeToolParams(item.arguments),
            error: item.error ? String(item.error.message || item.error) : null,
          }];
        }

        if (item.type === "file_change") {
          return [{
            type: "tool",
            stepIndex: itemId,
            name: "file_change",
            state: isCompleted ? "COMPLETED" : "ACTIVE",
            params: summarizeToolParams(item.changes),
            error: null,
          }];
        }

        return [];
      }

      if (ev.type === "turn.completed") {
        return [{
          type: "result",
          conversationId: ev.thread_id ? String(ev.thread_id) : null,
          response: lastResponse,
          durationSec: null,
          usage: ev.usage || null,
          deniedError: null,
          isError: false,
          error: null,
        }];
      }

      if (ev.type === "turn.failed" || ev.type === "error") {
        const errText = (ev.error && ev.error.message) || ev.message || "Codex turn failed";
        return [{
          type: "result",
          conversationId: ev.thread_id ? String(ev.thread_id) : null,
          response: lastResponse,
          durationSec: null,
          usage: null,
          deniedError: null,
          isError: true,
          error: String(errText),
        }];
      }

      return [];
    },
  };
}

function recoverTranscript() {
  return { recovered: false, text: "", stepIndex: null, createdAt: null, lastActivityMs: 0 };
}

function matchOrphanProcess(procArgs, { conversationId = "" } = {}) {
  const args = String(procArgs || "");
  const isHeadlessWorker = /\bexec\b/.test(args) && args.includes("--json");
  const targetConv = String(conversationId || "").trim();
  const matchesConversation = Boolean(targetConv && isHeadlessWorker && args.includes(targetConv));
  return { isHeadlessWorker, matchesConversation };
}

const codexDriver = {
  id: "codex",
  label: "OpenAI Codex CLI",
  envBinVar: "CODEX_BIN",
  binaryNames: ["codex"],
  get defaultModel() {
    return getDefaultModel();
  },
  defaultModels: DEFAULT_MODELS,
  capabilities: {
    warmPool: false,
    warmWorkerWaitsForInit: false,
    quotaUsage: false,
    dynamicModels: false,
    transcriptRecovery: false,
    jsonSchema: true,
    planMode: true,
    imageMode: "flag",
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
  codexDriver,
  DEFAULT_MODELS,
};
