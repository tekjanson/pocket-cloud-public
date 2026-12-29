"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const {
  resolveExecutable,
  buildHarnessChildEnv,
  probeBinaryVersion,
  parseJsonLoose,
  summarizeToolParams,
  extractStepProgressFromTool,
} = require("../binary");
const { getModelTiers } = require("../model-tiers");

const SAFE_CONV_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;

const DEFAULT_MODELS = [
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
  { id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)" },
  { id: "gemini-4-neon-high", label: "Gemini Neon (High)" },
  { id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" },
  { id: "gemini-4-neon-low", label: "Gemini Neon (Low)" },
  { id: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)" },
  { id: "gemini-helium-high", label: "Gemini Helium (High)" },
  { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
  { id: "gemini-helium-low", label: "Gemini Helium (Low)" },
  { id: "gemini-4-carbon-high", label: "Gemini Carbon (High)" },
  { id: "gemini-4-carbon-medium", label: "Gemini Carbon (Medium)" },
  { id: "gemini-4-carbon-low", label: "Gemini Carbon (Low)" },
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini Hydrogen (High)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini Hydrogen (Low)" },
  { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
  { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
  { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
];

function extractGroupModels(description) {
  const raw = String(description || "").trim();
  if (!raw) return [];
  const stripped = raw.replace(/^Models within this group:\s*/i, "");
  return stripped
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function inferUsageWindow(name, id) {
  const hay = `${id || ""} ${name || ""}`;
  if (/5\s*h|five\s*hour/i.test(hay)) return "5h";
  if (/week/i.test(hay)) return "weekly";
  return "";
}

function parseUsageOutput(rawStdout) {
  const text = String(rawStdout || "").trim();
  if (!text) {
    throw new Error("Empty output from agy /usage");
  }
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    const lines = text.split(/\r?\n/).reverse();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
      try {
        parsed = JSON.parse(trimmed);
        break;
      } catch {}
    }
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid JSON output from agy /usage");
  }
  if (parsed.status && parsed.status !== "SUCCESS") {
    throw new Error(parsed.error || `agy /usage returned ${parsed.status}`);
  }

  const cmdData = parsed.command && parsed.command.data && typeof parsed.command.data === "object"
    ? parsed.command.data
    : null;
  const description = cmdData && typeof cmdData.description === "string" ? cmdData.description : "";
  const rawText = typeof parsed.response === "string" ? parsed.response : "";
  let groups = [];

  if (cmdData && Array.isArray(cmdData.groups)) {
    groups = cmdData.groups.map((g) => {
      const gName = String((g && g.name) || "Quota Group").trim();
      const gDesc = String((g && g.description) || "").trim();
      const rawBuckets = Array.isArray(g && g.buckets) ? g.buckets : [];
      const buckets = rawBuckets.map((b) => {
        const bId = String((b && b.id) || "").trim();
        const bName = String((b && b.name) || "Remaining").trim();
        const rawFrac = Number(b && b.remaining_fraction);
        const remainingFraction = Number.isFinite(rawFrac)
          ? Math.max(0, Math.min(1, rawFrac))
          : 0;
        const remainingPct = Math.round(remainingFraction * 100);
        const usedPct = Math.max(0, 100 - remainingPct);
        const win = String((b && b.window) || "").trim() || inferUsageWindow(bName, bId);
        return {
          id: bId || `${gName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${win || "quota"}`,
          name: bName,
          window: win,
          description: String((b && b.description) || "").trim(),
          remainingFraction,
          remainingPct,
          usedPct,
          resetTime: b && b.reset_time ? String(b.reset_time) : null,
        };
      });
      return {
        name: gName,
        description: gDesc,
        models: extractGroupModels(gDesc),
        buckets,
      };
    });
  } else if (rawText) {
    const groupMap = new Map();
    for (const rawLine of rawText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const gName = parts[0].trim();
      const bName = parts[1].trim();
      const pctMatch = parts[2].trim().match(/(\d+(?:\.\d+)?)\s*%/);
      const pct = pctMatch ? Math.max(0, Math.min(100, Math.round(Number(pctMatch[1])))) : 0;
      const resetTime = parts[3] ? parts[3].trim() || null : null;
      const win = inferUsageWindow(bName, "");
      if (!groupMap.has(gName)) {
        groupMap.set(gName, { name: gName, description: "", models: [], buckets: [] });
      }
      groupMap.get(gName).buckets.push({
        id: `${gName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${win || groupMap.get(gName).buckets.length}`,
        name: bName,
        window: win,
        description: "",
        remainingFraction: pct / 100,
        remainingPct: pct,
        usedPct: Math.max(0, 100 - pct),
        resetTime,
      });
    }
    groups = Array.from(groupMap.values());
  }

  let bucketsCount = 0;
  let lowestBucket = null;
  for (const g of groups) {
    for (const b of g.buckets) {
      bucketsCount += 1;
      if (!lowestBucket || b.remainingPct < lowestBucket.remainingPct) {
        lowestBucket = {
          groupName: g.name,
          bucketId: b.id,
          bucketName: b.name,
          window: b.window,
          remainingPct: b.remainingPct,
          resetTime: b.resetTime,
        };
      }
    }
  }

  return {
    description,
    groups,
    summary: {
      groupsCount: groups.length,
      bucketsCount,
      lowestRemainingPct: lowestBucket ? lowestBucket.remainingPct : null,
      lowestBucket,
    },
    rawText,
  };
}

function recoverTranscript({ homeDir = null, appDataDir = null, conversationId, sinceIso = null } = {}) {
  const empty = { recovered: false, text: "", stepIndex: null, createdAt: null, lastActivityMs: 0 };
  const convId = String(conversationId || "").trim();
  if (!SAFE_CONV_ID_RE.test(convId)) return empty;
  const baseDir = appDataDir || path.join(homeDir || os.homedir() || "/tmp", ".gemini", "antigravity-cli");
  const transcriptPath = path.join(baseDir, "brain", convId, ".system_generated", "logs", "transcript.jsonl");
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
  const windowEntries = [];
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
    const entryMs = entry.created_at ? Date.parse(entry.created_at) : NaN;
    if (Number.isFinite(entryMs) && entryMs > lastActivityMs) {
      lastActivityMs = entryMs;
    }
    if (hasWindow) {
      if (!Number.isFinite(entryMs) || entryMs < sinceMs - 2000) continue;
    }
    if (entry.source !== "SYSTEM") {
      windowEntries.push(entry);
    }
  }

  if (!windowEntries.length) {
    return { ...empty, lastActivityMs };
  }
  const latest = windowEntries[windowEntries.length - 1];
  const noTools = !Array.isArray(latest.tool_calls) || latest.tool_calls.length === 0;
  const content = typeof latest.content === "string" ? latest.content.trim() : "";
  if (
    latest.source === "MODEL" &&
    latest.type === "PLANNER_RESPONSE" &&
    latest.status === "DONE" &&
    noTools &&
    content.length > 0
  ) {
    return {
      recovered: true,
      text: content,
      stepIndex: latest.step_index ?? null,
      createdAt: latest.created_at || null,
      lastActivityMs,
    };
  }
  return { ...empty, lastActivityMs };
}

function getExtraWinDirs(env = process.env) {
  const localAppData = (env && env.LOCALAPPDATA) || process.env.LOCALAPPDATA;
  return [
    localAppData ? path.win32.join(localAppData, "Programs", "antigravity") : "",
    localAppData ? path.win32.join(localAppData, "antigravity", "bin") : "",
  ].filter(Boolean);
}

function resolveBinary({ homeDir = os.homedir(), env = process.env } = {}) {
  return resolveExecutable({
    envVar: "AGY_BIN",
    binaryNames: ["agy"],
    homeDir,
    env,
    skipRemoteAgyShim: true,
    extraWinDirs: getExtraWinDirs(env),
  });
}

function buildChildEnv({ homeDir = os.homedir(), baseEnv = process.env, clusterRepoRoot = null } = {}) {
  return buildHarnessChildEnv({ homeDir, harnessId: "agy", baseEnv, clusterRepoRoot });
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
  return process.env.AGY_MODEL || getModelTiers().chat;
}

function listModels({ homeDir = os.homedir(), env = process.env, resolved = null } = {}) {
  const defModel = getDefaultModel();
  const binRes = resolved || resolveBinary({ homeDir, env });
  if (!binRes) {
    return Promise.resolve({ ok: true, defaultModel: defModel, models: DEFAULT_MODELS, fallback: true });
  }
  return new Promise((resolve) => {
    execFile(
      binRes.bin,
      ["models"],
      {
        timeout: 8000,
        env: buildChildEnv({ homeDir, baseEnv: env }),
        shell: Boolean(binRes.useShell),
        windowsHide: true,
      },
      (err, stdout) => {
        if (!err && stdout) {
          const parsed = [];
          for (const rawLine of String(stdout).split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line.startsWith("Fetching ")) continue;
            const tabIdx = line.search(/\t/);
            if (tabIdx > 0) {
              const id = line.slice(0, tabIdx).trim();
              const label = line.slice(tabIdx).trim();
              if (id) parsed.push({ id, label: label || id });
            }
          }
          if (parsed.length) {
            return resolve({ ok: true, defaultModel: defModel, models: parsed, fallback: false });
          }
        }
        resolve({ ok: true, defaultModel: defModel, models: DEFAULT_MODELS, fallback: true });
      }
    );
  });
}

function fetchUsage({ homeDir = os.homedir(), env = process.env, resolved = null } = {}) {
  const binRes = resolved || resolveBinary({ homeDir, env });
  if (!binRes) {
    return Promise.resolve({
      ok: false,
      supported: true,
      error: "'agy' CLI binary not found",
    });
  }
  const args = ["--output-format", "json"];
  if (!binRes.useShell) {
    args.push("--settings", JSON.stringify({ disableSlashCommands: false }));
  }
  args.push("--print-timeout", "20s", "-p=/usage");

  return new Promise((resolve) => {
    execFile(
      binRes.bin,
      args,
      {
        cwd: homeDir || os.homedir(),
        timeout: 22000,
        maxBuffer: 2 * 1024 * 1024,
        env: buildChildEnv({ homeDir, baseEnv: env }),
        shell: Boolean(binRes.useShell),
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        try {
          if (err && !String(stdout || "").trim()) {
            throw new Error(String(stderr || err.message || "Failed running agy /usage").trim());
          }
          const parsed = parseUsageOutput(stdout);
          resolve({ ok: true, supported: true, ...parsed });
        } catch (parseErr) {
          const errDetail = String(stderr || "").trim();
          const errMsg = errDetail && errDetail !== parseErr.message
            ? `${parseErr.message} (${errDetail.split(/\r?\n/)[0]})`
            : parseErr.message || "Failed to fetch agy /usage";
          resolve({ ok: false, supported: true, error: errMsg });
        }
      }
    );
  });
}

function buildChatArgs({
  prompt,
  model = getDefaultModel(),
  mode = "auto",
  conversationId = null,
  addDirs = [],
  disableSlashCommands = false,
} = {}) {
  const args = ["--output-format", "stream-json", "--model", String(model || getDefaultModel()).trim()];
  if (disableSlashCommands) {
    args.push("--disable-slash-commands");
  }
  if (conversationId) {
    args.push("--conversation", String(conversationId));
  }
  if (mode === "plan") {
    args.push("--mode", "plan", "--dangerously-skip-permissions");
  } else if (mode === "auto") {
    args.push("--dangerously-skip-permissions");
  }
  for (const dir of addDirs || []) {
    if (dir && fs.existsSync(dir)) {
      args.push("--add-dir", dir);
    }
  }
  const promptStr = String(prompt || "");
  const hasLeadingSlash = /^\/[a-z][a-z0-9_-]*(?:\s|$)/i.test(promptStr.trim());
  if (hasLeadingSlash && !disableSlashCommands) {
    args.push("--settings", JSON.stringify({ disableSlashCommands: false }));
  }
  // Always attach prompt directly with '=' so flags or leading dashes never break parsing
  args.push(`-p=${promptStr}`);
  return args;
}

function buildOneShotArgs(opts = {}) {
  return buildChatArgs(opts);
}

function buildWarmWorkerArgs({
  model = getDefaultModel(),
  conversationId = "",
  addDirs = [],
  effort = "low",
  disableSlashCommands = true,
} = {}) {
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--model",
    String(model || getDefaultModel()).trim(),
  ];
  if (effort) {
    args.push("--effort", String(effort));
  }
  if (disableSlashCommands) {
    args.push("--disable-slash-commands");
  }
  args.push("--dangerously-skip-permissions");
  for (const dir of addDirs || []) {
    if (dir && fs.existsSync(dir)) {
      args.push("--add-dir", dir);
    }
  }
  if (conversationId) {
    args.push("--conversation", String(conversationId));
  }
  return args;
}

function formatWarmUserMessage(promptText) {
  return JSON.stringify({
    event: "user",
    message: { role: "user", content: String(promptText || "") },
  });
}

function buildJsonPromptArgs({
  prompt,
  model = getModelTiers().json,
  jsonSchema = null,
  effort = null,
  mode = "plan",
} = {}) {
  const resolvedModel = String(model || getDefaultModel()).trim();
  const args = [
    "-p",
    String(prompt || ""),
    "--output-format",
    "json",
    "--model",
    resolvedModel,
  ];
  const hasEffortSuffix = /-(?:low|medium|high|xhigh|max)$/i.test(resolvedModel);
  if (effort && !hasEffortSuffix) {
    args.push("--effort", String(effort));
  }
  args.push(
    "--disable-slash-commands",
    "--mode",
    String(mode || "plan")
  );
  if (jsonSchema) {
    args.push("--json-schema", String(jsonSchema));
  }
  return { args, cleanup: null };
}

function parseJsonPromptOutput(rawStdout) {
  const outer = parseJsonLoose(rawStdout);
  const responseText = outer && typeof outer.response === "string" ? outer.response : rawStdout;
  const parsed = parseJsonLoose(responseText);
  return {
    data: parsed,
    error: (outer && outer.error) || null,
  };
}

function formatImagesPromptHint(images = [], { style = "chat" } = {}) {
  if (!Array.isArray(images) || !images.length) return "";
  if (style === "compiled") {
    const imgLines = images
      .map((img, i) => `Image ${i + 1} (${img.name || img.fileName || "frame"}): ${img.path || img.diskPath}`)
      .join("\n");
    return `[Attached images — use your read_file tool to inspect these local image files directly before answering]\n${imgLines}`;
  }
  const refs = images.map((img) => `- [${img.name || "image"}](file://${img.path})`).join("\n");
  return [
    `Attached image${images.length > 1 ? "s" : ""}:`,
    refs,
    `(Please use your read_file tool to inspect the image file${images.length > 1 ? "s" : ""} to understand and answer the user's request.)`,
  ].join("\n");
}

function createStreamParser() {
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

      if (ev.event === "init") {
        return [{
          type: "init",
          conversationId: ev.conversation_id ? String(ev.conversation_id) : null,
          model: (ev.init && ev.init.model) || null,
          cwd: (ev.init && ev.init.cwd) || null,
        }];
      }

      if (ev.event === "step_update") {
        const su = ev.step_update || {};
        const events = [];
        const convId = ev.conversation_id || su.conversation_id || null;
        if (convId) {
          events.push({ type: "meta", conversationId: String(convId) });
        }
        if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
          events.push({ type: "delta", text: su.text_delta });
        }
        if (typeof su.thinking_delta === "string" && su.thinking_delta.length > 0) {
          events.push({ type: "thinking", text: su.thinking_delta });
        }
        if (su.step_type === "tool" && su.tool_name) {
          const ti = su.tool_info || {};
          const errMsg = ti.error && ti.error.message ? String(ti.error.message) : null;
          events.push({
            type: "tool",
            stepIndex: su.step_index ?? null,
            name: su.tool_name,
            state: su.state || null,
            params: summarizeToolParams(ti.parameters) || "",
            error: errMsg,
          });
          const stepProgress = extractStepProgressFromTool(su.tool_name, ti.parameters);
          if (stepProgress) {
            events.push({
              type: "progress",
              ...stepProgress,
              source: su.tool_name,
            });
          }
        }
        return events;
      }

      if (ev.event === "result") {
        const r = ev.result || {};
        const denied = Array.isArray(r.denied_actions) && r.denied_actions.length
          ? `Action required higher permission (${r.denied_actions.map((d) => d.action || d.display_name).join(", ")})`
          : null;
        const isError = r.status === "ERROR" || Boolean(r.error);
        return [{
          type: "result",
          conversationId: r.conversation_id ? String(r.conversation_id) : null,
          response: typeof r.response === "string" ? r.response : "",
          durationSec: typeof r.duration_seconds === "number" ? Number(r.duration_seconds.toFixed(2)) : null,
          usage: r.usage || null,
          deniedError: denied,
          isError,
          error: isError ? (r.error || "AGY worker error") : null,
        }];
      }

      return [];
    },
  };
}

function matchOrphanProcess(procArgs, { conversationId = "" } = {}) {
  const args = String(procArgs || "");
  const isHeadlessWorker = args.includes("--output-format") && args.includes("stream-json");
  const targetConv = String(conversationId || "").trim();
  const matchesConversation = Boolean(targetConv && args.includes("--conversation") && args.includes(targetConv));
  return { isHeadlessWorker, matchesConversation };
}

const agyDriver = {
  id: "agy",
  label: "Antigravity (AGY)",
  envBinVar: "AGY_BIN",
  binaryNames: ["agy"],
  get defaultModel() {
    return getDefaultModel();
  },
  defaultModels: DEFAULT_MODELS,
  capabilities: {
    warmPool: true,
    warmWorkerWaitsForInit: true,
    quotaUsage: true,
    dynamicModels: true,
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
  parseUsageOutput,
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
  agyDriver,
  DEFAULT_MODELS,
  parseUsageOutput,
  recoverTranscript,
};
