"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");
const { loadShared } = require("./shared-loader");
const { createWebPushManager } = require("./web-push");

const agentHarness = loadShared("agent-harness");
const {
  agyDriver,
  defaultRegistry: defaultHarnessRegistry,
  parseUsageOutput: parseAgyUsageOutput,
  recoverAgyTranscript: readCompletedReplyFromTranscript,
  getModelTiers,
  isHeavyGeminiModel,
  isFastGeminiModel,
  createUsageBreakdownTracker,
} = agentHarness;

const MAX_SESSIONS = 50;
const MAX_HIDDEN_SESSIONS = 100;
const MAX_BACKGROUND_SESSIONS = 15;
const MAX_RUNS = 30;
const MAX_QUEUE_ITEMS = 80;
const USAGE_CACHE_TTL_MS = 120000;
const USAGE_FORCE_MIN_GAP_MS = 5000;
const AUTO_RESUME_ENABLED = process.env.AGY_AUTO_RESUME !== "0";
const AUTO_RESUME_MAX_ATTEMPTS = 2;
const AUTO_RESUME_WINDOW_MS = 15 * 60 * 1000;
const AUTO_RESUME_MAX_AGE_MS = 30 * 60 * 1000;
const DEFAULT_RUN_TIMEOUT_MS = Math.max(0, parseInt(process.env.AGY_RUN_TIMEOUT_MS || "0", 10) || 0);
const DEFAULT_STALL_TIMEOUT_MS = Math.max(0, parseInt(process.env.AGY_STALL_TIMEOUT_MS || "240000", 10) || 240000);
const DEFAULT_TOOL_STALL_TIMEOUT_MS = Math.max(0, parseInt(process.env.AGY_TOOL_STALL_TIMEOUT_MS || "600000", 10) || 600000);
const DEFAULT_STALL_CHECK_INTERVAL_MS = 15000;
const DEFAULT_RESULT_EXIT_GRACE_MS = 8000;
const DEFAULT_AUTO_RECOVER_DELAY_MS = 3000;
const DEFAULT_MODEL = process.env.AGY_MODEL || getModelTiers().chat;
const DEFAULT_NTFY_SERVER_URL = "https://ntfy.sh";
const DEFAULT_PUSH_CLICK_BASE_URL = "http://pocket-cloud.local:8080";

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data, compact = false) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const json = compact ? JSON.stringify(data) : JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmp, json, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function stripMarkdownForSnippet(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

function truncateSnippet(str, maxLen) {
  const clean = String(str || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? clean.slice(0, maxLen - 3) + "..." : clean;
}

function buildSearchSnippet(text, queryLower, maxLen = 140) {
  const clean = stripMarkdownForSnippet(text).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean.length <= maxLen) return clean;
  const q = String(queryLower || "").trim().toLowerCase();
  if (!q) return truncateSnippet(clean, maxLen);
  const idx = clean.toLowerCase().indexOf(q);
  if (idx < 0) return truncateSnippet(clean, maxLen);
  const half = Math.max(20, Math.floor((maxLen - q.length) / 2));
  let start = Math.max(0, idx - half);
  let end = Math.min(clean.length, start + maxLen);
  if (end - start < maxLen) {
    start = Math.max(0, end - maxLen);
  }
  const prefix = start > 0 ? "..." : "";
  const suffix = end < clean.length ? "..." : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

function matchSessionQuery(session, rawQuery) {
  const trimmed = String(rawQuery || "").trim().toLowerCase();
  if (!trimmed) return null;
  const terms = trimmed.split(/\s+/).filter(Boolean);
  if (!terms.length) return null;

  const title = String(session.title || "");
  const titleLower = title.toLowerCase();
  if (terms.every((t) => titleLower.includes(t))) {
    return { rank: 0, matchSource: "title", matchSnippet: "" };
  }

  const metaParts = [
    title,
    session.workspaceName || "",
    session.workspace || "",
    session.model || "",
    session.harness || "",
    session.source || "",
    session.id || "",
    session.conversationId || "",
  ];
  const metaLower = metaParts.join(" ").toLowerCase();
  if (terms.every((t) => metaLower.includes(t))) {
    return { rank: 1, matchSource: "meta", matchSnippet: "" };
  }

  const msgs = Array.isArray(session.messages) ? session.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (!m) continue;
    const body = `${m.text || ""}${m.error ? `\n${m.error}` : ""}`;
    if (!body) continue;
    const bodyLower = body.toLowerCase();
    if (terms.every((t) => bodyLower.includes(t))) {
      const anchor = bodyLower.includes(trimmed) ? trimmed : terms[0];
      return {
        rank: 2,
        matchSource: "message",
        matchSnippet: buildSearchSnippet(body, anchor, 140),
      };
    }
  }

  const allMsgTexts = [];
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i];
    if (!m) continue;
    const body = `${m.text || ""}${m.error ? `\n${m.error}` : ""}`;
    if (body) allMsgTexts.push(body);
  }
  const combinedLower = `${metaLower}\n${allMsgTexts.join("\n").toLowerCase()}`;
  if (terms.every((t) => combinedLower.includes(t))) {
    const nonMetaTerms = terms.filter((t) => !metaLower.includes(t));
    let snippet = "";
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      if (!m) continue;
      const body = `${m.text || ""}${m.error ? `\n${m.error}` : ""}`;
      if (!body) continue;
      const bodyLower = body.toLowerCase();
      const hit = nonMetaTerms.find((t) => bodyLower.includes(t)) || terms.find((t) => bodyLower.includes(t));
      if (hit) {
        snippet = buildSearchSnippet(body, hit, 140);
        break;
      }
    }
    return { rank: 3, matchSource: "message", matchSnippet: snippet };
  }

  return null;
}

const BACKGROUND_SESSION_SOURCES = new Set([
  "pocket-call",
  "pocket-call-worker",
  "riddles-diary",
  "riddles-diary-workload",
  "even-caster",
  "even-ai",
  "even-ai:bg",
  "even-g2-comms",
  "glasses-mic",
  "esp-voice",
  "paper-caster",
  "cad-studio",
  "eval",
  "ai-eval",
  "guardian",
  "auto-resume",
  "video-token-burner",
]);

function isBackgroundSessionSource(source) {
  const s = String(source || "").trim().toLowerCase();
  if (!s) return false;
  if (BACKGROUND_SESSION_SOURCES.has(s)) return true;
  return s.endsWith("-worker") || s.endsWith("-workload") || s.endsWith("-burner");
}

function isBackgroundSession(session) {
  if (!session || typeof session !== "object") return false;
  if (session.isBackground === true || session.hidden === true) return true;
  if (isBackgroundSessionSource(session.source)) return true;
  const title = String(session.title || "").trim();
  return /^(\[Cross-Surface Continuity Capsule\]|\[Surface handoff:|You are an asynchronous Pocket Call|You are executing an approved background workload|You are the Pocket Cloud Video Studio Quality Perfection Director|Burner #\d+|You are Polly\b|You are Pocket Cloud (?:AGY|AI))/i.test(
    title
  );
}

function deriveCleanSessionTitle(cleanPrompt, source = "", hasImages = false) {
  const text = String(cleanPrompt || "").trim();
  const burnerSpinMatch = text.match(/Token Burner Spin #(\d+)/i);
  if (burnerSpinMatch || String(source || "").trim().toLowerCase() === "video-token-burner") {
    const projectMatch = text.match(/^Project:\s*([^\s(]+)/im);
    const spinNum = burnerSpinMatch ? burnerSpinMatch[1] : null;
    const projectId = projectMatch && projectMatch[1] ? projectMatch[1].trim() : null;
    if (spinNum && projectId) return `Burner #${spinNum} · ${projectId}`.slice(0, 72);
    if (spinNum) return `Burner #${spinNum}`.slice(0, 72);
    if (projectId) return `Burner · ${projectId}`.slice(0, 72);
    return "Token Burner Spin";
  }
  const taskMatch = text.match(/^Task Title:\s*(.+)$/im);
  if (taskMatch && taskMatch[1]) {
    const cleanTask = taskMatch[1].trim();
    if (cleanTask) return cleanTask.slice(0, 72);
  }
  if (/^(\[Surface handoff:|\[Cross-Surface Continuity Capsule\])/i.test(text)) {
    const briefMatch = text.match(/Brief:\s*title=([^\n|]+)/i);
    if (briefMatch && briefMatch[1]) {
      const briefTitle = briefMatch[1].trim();
      if (briefTitle && !/^you are\b/i.test(briefTitle)) {
        return briefTitle.slice(0, 72);
      }
    }
    const userMatches = [...text.matchAll(/^User:\s*(.+)$/gim)];
    for (let i = userMatches.length - 1; i >= 0; i -= 1) {
      const candidate = String(userMatches[i][1] || "").trim();
      if (candidate && !/^you are\b/i.test(candidate)) {
        return candidate.slice(0, 72);
      }
    }
    if (String(source || "").includes("pocket-call")) {
      return String(source || "").includes("worker") ? "Pocket Call · Worker" : "Pocket Call · Voice Session";
    }
    return "Background Worker";
  }
  if (/^(You are an asynchronous Pocket Call|You are executing an approved background workload)/i.test(text)) {
    return String(source || "").includes("riddles-diary") ? "Diary Workload" : "Pocket Call · Worker";
  }
  return text.split(/\r?\n/)[0].slice(0, 72) || (hasImages ? "Image Analysis" : "AGY Chat");
}

function extractAttentionSnippet(text, error, tools) {
  if (error) {
    const firstLine = String(error).split(/\r?\n/).find((l) => l.trim()) || String(error);
    return truncateSnippet(firstLine, 120);
  }
  let rawText = String(text || "");
  const trimmedRaw = rawText.trim();
  if (trimmedRaw.startsWith("{")) {
    let parsedObj = null;
    try {
      parsedObj = JSON.parse(trimmedRaw);
    } catch {
      const jsonLine = trimmedRaw.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
      if (jsonLine) {
        try {
          parsedObj = JSON.parse(jsonLine);
        } catch {}
      }
    }
    if (parsedObj && typeof parsedObj === "object") {
      const extracted =
        (typeof parsedObj.spokenSummary === "string" && parsedObj.spokenSummary.trim()) ||
        (typeof parsedObj.summary === "string" && parsedObj.summary.trim()) ||
        "";
      if (extracted) rawText = extracted;
    }
  }
  const tailText = rawText.length > 2500 ? rawText.slice(-2500) : rawText;
  const cleaned = stripMarkdownForSnippet(tailText);
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*•\d.]+\s+/, "").trim())
    .filter((l) => l.length > 0 && !/^[-_=]{3,}$/.test(l));
  if (lines.length) {
    const tail = lines.slice(-4);
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      if (tail[i].includes("?")) {
        return truncateSnippet(tail[i], 130);
      }
    }
    return truncateSnippet(lines[lines.length - 1], 130);
  }
  if (Array.isArray(tools) && tools.length) {
    return `Used ${tools.length} tool${tools.length === 1 ? "" : "s"}`;
  }
  return "";
}

const INPUT_PROMPT_RE =
  /\b(would you like|do you want|should i|which (option|one|approach|way)|let me know|please confirm|ready to proceed|approve|your thoughts|what do you think|need your input|before i proceed|want me to)\b/i;

function detectNeedsUserInput(msg, session) {
  if (!msg || msg.role !== "assistant") {
    return { asksInput: false, kind: "idle" };
  }
  if (msg.status === "error") {
    if (/permission|denied/i.test(String(msg.error || ""))) {
      return { asksInput: true, kind: "permission" };
    }
    return { asksInput: true, kind: "error" };
  }
  if (msg.status === "cancelled") {
    return { asksInput: false, kind: "idle" };
  }
  if (msg.status === "done") {
    const tools = Array.isArray(msg.tools) ? msg.tools : [];
    if (tools.some((t) => t && t.name === "ask_question")) {
      return { asksInput: true, kind: "question" };
    }
    if (session && session.mode === "plan") {
      return { asksInput: true, kind: "plan" };
    }
    const plain = String(msg.text || "").replace(/```[\s\S]*?```/g, " ").trim();
    const tail = plain.slice(-600);
    if (tail.includes("?") || INPUT_PROMPT_RE.test(tail)) {
      return { asksInput: true, kind: "question" };
    }
    return { asksInput: false, kind: "completed" };
  }
  return { asksInput: false, kind: "idle" };
}

function classifySessionAttention(session, activeRun = null, nowMs = Date.now()) {
  const s = session || {};
  const msgs = Array.isArray(s.messages) ? s.messages : [];
  const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
  let lastAssistant = null;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i] && msgs[i].role === "assistant") {
      lastAssistant = msgs[i];
      break;
    }
  }

  const isRunning =
    Boolean(activeRun && activeRun.status === "running") ||
    Boolean(lastMsg && lastMsg.role === "assistant" && lastMsg.status === "streaming");

  if (isRunning) {
    const tools = (lastAssistant && Array.isArray(lastAssistant.tools)) ? lastAssistant.tools : [];
    let activeTool = (activeRun && activeRun.currentTool) || null;
    for (let i = tools.length - 1; i >= 0; i -= 1) {
      if (tools[i] && tools[i].state === "ACTIVE") {
        activeTool = tools[i].name;
        break;
      }
    }
    if (!activeTool && tools.length && tools[tools.length - 1]) {
      activeTool = tools[tools.length - 1].name || null;
    }
    const toolCount = tools.length;
    return {
      runStatus: "running",
      activeRunId: activeRun ? activeRun.runId : null,
      runStartedAt: (activeRun && activeRun.startedAt) || (lastAssistant && lastAssistant.createdAt) || s.updatedAt || null,
      activeTool,
      toolCount,
      needsAttention: false,
      unread: false,
      flagged: Boolean(s.flagged),
      attentionKind: "running",
      attentionLabel: "Working",
      attentionSnippet: activeTool
        ? `Running ${activeTool}${toolCount ? ` (${toolCount} tool${toolCount === 1 ? "" : "s"})` : ""}`
        : "Thinking...",
      lastSeenAt: s.lastSeenAt || null,
      lastCompletedAt: s.lastCompletedAt || null,
    };
  }

  const lastCompletedAt =
    s.lastCompletedAt ||
    (lastAssistant && lastAssistant.finishedAt) ||
    (lastAssistant && lastAssistant.status && lastAssistant.status !== "streaming" ? (s.updatedAt || lastAssistant.createdAt || null) : null);

  const detected = detectNeedsUserInput(lastAssistant, s);
  const completedMs = lastCompletedAt ? Date.parse(lastCompletedAt) : NaN;
  const seenMs = s.lastSeenAt ? Date.parse(s.lastSeenAt) : NaN;

  let unread = false;
  if (Number.isFinite(seenMs)) {
    unread = Number.isFinite(completedMs) && completedMs > seenMs;
  } else if (lastAssistant && Number.isFinite(completedMs)) {
    const ageMs = nowMs - completedMs;
    if (lastAssistant.status === "error" && ageMs <= 24 * 60 * 60 * 1000) {
      unread = true;
    } else if (lastAssistant.status === "done" && ageMs <= 6 * 60 * 60 * 1000 && detected.asksInput) {
      unread = true;
    }
  }

  if (s.userHidden === true) {
    const toolCount = (lastAssistant && Array.isArray(lastAssistant.tools)) ? lastAssistant.tools.length : 0;
    return {
      runStatus: lastAssistant ? (lastAssistant.status || "idle") : "idle",
      activeRunId: null,
      runStartedAt: null,
      activeTool: null,
      toolCount,
      needsAttention: false,
      unread: false,
      flagged: false,
      attentionKind: "idle",
      attentionLabel: "Hidden",
      attentionSnippet: extractAttentionSnippet(
        lastAssistant && lastAssistant.text,
        lastAssistant && lastAssistant.error,
        lastAssistant && lastAssistant.tools
      ),
      lastSeenAt: s.lastSeenAt || null,
      lastCompletedAt: lastCompletedAt || null,
    };
  }

  const flagged = Boolean(s.flagged);
  const background = isBackgroundSession(s);
  const isCancelled = Boolean(lastAssistant && lastAssistant.status === "cancelled");
  const needsAttention = background ? flagged : flagged || (unread && Boolean(lastAssistant) && !isCancelled);

  let attentionKind = "idle";
  let attentionLabel = lastAssistant && lastAssistant.status === "error" ? "Error (seen)" : "Caught up";

  if (needsAttention) {
    if (flagged && !unread) {
      if (["permission", "error", "plan", "question"].includes(detected.kind)) {
        attentionKind = detected.kind;
      } else {
        attentionKind = "flagged";
      }
    } else {
      attentionKind = detected.kind === "idle" ? "flagged" : detected.kind;
    }
    const labelMap = {
      permission: "Permission",
      error: "Error",
      plan: "Plan review",
      question: "Needs thoughts",
      completed: "Reply ready",
      flagged: flagged && !unread ? "Flagged" : "Needs thoughts",
    };
    attentionLabel = labelMap[attentionKind] || "Needs thoughts";
  }

  const toolCount = (lastAssistant && Array.isArray(lastAssistant.tools)) ? lastAssistant.tools.length : 0;
  return {
    runStatus: lastAssistant ? (lastAssistant.status || "idle") : "idle",
    activeRunId: null,
    runStartedAt: null,
    activeTool: null,
    toolCount,
    needsAttention,
    unread,
    flagged,
    attentionKind,
    attentionLabel,
    attentionSnippet: extractAttentionSnippet(
      lastAssistant && lastAssistant.text,
      lastAssistant && lastAssistant.error,
      lastAssistant && lastAssistant.tools
    ),
    lastSeenAt: s.lastSeenAt || null,
    lastCompletedAt: lastCompletedAt || null,
  };
}

const CLUSTER_TOPIC_RE =
  /\b(pocket[\s-]?cloud|clusterctl|cluster[\s-]?(agent|bridge|guardian|status|nodes|health|mesh|power|energy|fleet|overview)|guardian|zrp-?12|node-red|zigbee2mqtt|mosquitto|tailscale|runit|waymark(\.local)?|pocket-cloud\.local|knowledge[\s-]?graph|roadmap|linker|blog|cad[\s-]?studio|home[\s-]?hub|paper[\s-]?caster|even[\s-]?caster|disc[\s-]?caster|game[\s-]?caster|sound[\s-]?caster|media[\s-]?caster|vision[\s-]?lab|esp[\s-]?flasher|mqtt[\s-]?profiler)\b/i;

function shouldInjectClusterContext(prompt) {
  return CLUSTER_TOPIC_RE.test(String(prompt || ""));
}

function isWaymarkWorkspace(workspacePath) {
  const raw = String(workspacePath || "").trim();
  if (!raw) return false;
  return /^waymark$/i.test(path.basename(raw));
}

function parseLeadingSlashCommand(prompt) {
  const s = String(prompt || "").trim();
  const m = s.match(/^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i);
  if (!m) return null;
  return { command: m[1].toLowerCase(), rest: String(m[2] || "").trim() };
}

function buildEffectivePrompt({
  cleanPrompt,
  session = null,
  getClusterContext = null,
  nowMs = Date.now(),
  images = [],
  driver = null,
} = {}) {
  let promptStr = String(cleanPrompt || "").trim();
  if (!promptStr && Array.isArray(images) && images.length) {
    promptStr = images.length === 1 ? "Please inspect the attached image and describe what you see." : "Please inspect the attached images and describe what you see.";
  }
  const slashInfo = parseLeadingSlashCommand(promptStr);
  const blocks = [];
  if (Array.isArray(images) && images.length) {
    const activeDriver = driver || agyDriver;
    const imgBlock = typeof activeDriver.formatImagesPromptHint === "function"
      ? activeDriver.formatImagesPromptHint(images, { style: "chat" })
      : agyDriver.formatImagesPromptHint(images, { style: "chat" });
    if (imgBlock) {
      if (slashInfo) {
        blocks.push(imgBlock);
      } else {
        promptStr = `${imgBlock}\n\n${promptStr}`;
      }
    }
  }

  let injected = false;
  let waymarkHintInjected = false;

  if (shouldInjectClusterContext(promptStr) && typeof getClusterContext === "function") {
    const lastInjectMs = session && session.clusterContextInjectedAt ? Date.parse(session.clusterContextInjectedAt) : 0;
    if (!(lastInjectMs > 0 && nowMs - lastInjectMs < 3600000)) {
      let ctx = "";
      try {
        ctx = String(getClusterContext() || "").trim();
      } catch {
        ctx = "";
      }
      if (ctx) {
        blocks.push(
          "[Background context — Pocket Cloud cluster reference. You are Polly (Polly Pocket Cloud), a general-purpose AGY coding assistant and copilot; use this cluster context ONLY because the user mentioned the cluster/infrastructure in this message. Keep your focus strictly on what the user asked.]",
          ctx,
          "[End background context]"
        );
        injected = true;
      }
    }
  }

  if (session && isWaymarkWorkspace(session.workspace)) {
    const lastHintMs = session.waymarkE2eHintInjectedAt ? Date.parse(session.waymarkE2eHintInjectedAt) : 0;
    if (!(lastHintMs > 0 && nowMs - lastHintMs < 300000)) {
      blocks.push(
        "[Pocket Cloud AGY workspace hint — Waymark]",
        "Waymark E2E tests default to the distributed Pocket Cloud runner (workstation + Android nodes) via `npm test`, `npm run test:e2e`, `npm run test:changed`, or `npm run test:cluster`.",
        "Use `WAYMARK_E2E_LOCAL_ONLY=1` or `npm run test:local` only when local debugging or `--headed` mode is explicitly needed.",
        "[End workspace hint]"
      );
      waymarkHintInjected = true;
    }
  }

  if (blocks.length === 0) {
    return {
      effectivePrompt: promptStr,
      injected: false,
      waymarkHintInjected: false,
      slashCommand: slashInfo ? slashInfo.command : null,
    };
  }
  const effectivePrompt = slashInfo
    ? [promptStr, "", ...blocks].join("\n")
    : [...blocks, "", promptStr].join("\n");
  return {
    effectivePrompt,
    injected,
    waymarkHintInjected,
    slashCommand: slashInfo ? slashInfo.command : null,
  };
}

function readCloudflareDomainFromDir(clusterDir) {
  if (!clusterDir) return "";
  try {
    const cfPath = path.join(clusterDir, "cloudflare.env");
    if (!fs.existsSync(cfPath)) return "";
    const raw = fs.readFileSync(cfPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.trim().match(/^CLOUDFLARE_DOMAIN\s*=\s*(.+)$/);
      if (m) return m[1].replace(/^['"]|['"]$/g, "").trim();
    }
  } catch {}
  return "";
}

function resolveDefaultPushClickBaseUrl(clusterDir) {
  if (!clusterDir) return DEFAULT_PUSH_CLICK_BASE_URL;
  const remoteCfg = readJsonSafe(path.join(clusterDir, "remote-config.json"), null);
  if (remoteCfg && typeof remoteCfg === "object") {
    const rawUrl = String(remoteCfg.url || "").trim().replace(/\/+$/, "");
    if (/^https?:\/\//i.test(rawUrl)) {
      return rawUrl;
    }
    const handle = String(remoteCfg.handle || "").trim();
    if (handle) {
      const domain = String(remoteCfg.domain || readCloudflareDomainFromDir(clusterDir) || "pocket-cloud.dev").trim();
      if (domain) {
        return `https://${handle}.${domain}`;
      }
    }
  }
  return DEFAULT_PUSH_CLICK_BASE_URL;
}

function isValidNtfyViewUrl(url) {
  return /^(?:https?|pocketcloud):\/\//i.test(String(url || "").trim());
}

function buildPocketCloudAppDeepLink({ clickBaseUrl = "", tab = "agy", url = "", sessionId = "", path = "" } = {}) {
  const params = new URLSearchParams();
  const cleanTab = String(tab || "agy").trim().toLowerCase();
  if (cleanTab) params.set("tab", cleanTab);
  const cleanBase = String(clickBaseUrl || "").trim().replace(/\/+$/, "");
  if (cleanBase && /^https?:\/\//i.test(cleanBase)) {
    params.set("base", cleanBase);
  }
  const cleanSession = String(sessionId || "").trim();
  if (cleanSession) params.set("session", cleanSession);
  const cleanPath = String(path || "").trim();
  if (cleanPath) params.set("path", cleanPath);
  const cleanUrl = String(url || "").trim();
  if (cleanUrl && /^https?:\/\//i.test(cleanUrl)) {
    params.set("url", cleanUrl);
  }
  return `pocketcloud://open?${params.toString()}`;
}

function wrapUrlForPocketCloudApp(rawUrl, { clickBaseUrl = "", tab = "", sessionId = "" } = {}) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  if (/^pocketcloud:\/\//i.test(trimmed)) return trimmed;
  if (!/^https?:\/\//i.test(trimmed)) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  const origin = parsed.origin || String(clickBaseUrl || "").trim().replace(/\/+$/, "");
  const pathname = parsed.pathname || "/";
  const hash = parsed.hash || "";
  let inferredTab = String(tab || "").trim().toLowerCase();
  if (!inferredTab) {
    if (pathname.startsWith("/pocket-call")) inferredTab = "call";
    else if (hash.startsWith("#agy")) inferredTab = "agy";
    else inferredTab = "apps";
  }
  let resolvedSession = String(sessionId || "").trim();
  if (!resolvedSession && hash.includes("?")) {
    try {
      const hashParams = new URLSearchParams(hash.slice(hash.indexOf("?") + 1));
      resolvedSession = String(hashParams.get("session") || "").trim();
    } catch {}
  }
  return buildPocketCloudAppDeepLink({
    clickBaseUrl: origin || clickBaseUrl,
    tab: inferredTab,
    url: trimmed,
    sessionId: resolvedSession,
  });
}

function normalizePushConfig(raw = {}, fallbackClickBaseUrl = DEFAULT_PUSH_CLICK_BASE_URL) {
  const src = raw && typeof raw === "object" ? raw : {};
  let serverUrl = String(src.serverUrl || DEFAULT_NTFY_SERVER_URL).trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(serverUrl)) {
    serverUrl = DEFAULT_NTFY_SERVER_URL;
  }
  const topic = String(src.topic || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "")
    .slice(0, 64);
  const token = typeof src.token === "string" ? src.token.trim() : "";
  const mode = src.mode === "attention" ? "attention" : "all";
  const cleanFallback = String(fallbackClickBaseUrl || DEFAULT_PUSH_CLICK_BASE_URL).trim().replace(/\/+$/, "");
  const fallbackClick = /^https?:\/\//i.test(cleanFallback) ? cleanFallback : DEFAULT_PUSH_CLICK_BASE_URL;
  let clickBaseUrl =
    src.clickBaseUrl === ""
      ? ""
      : String(src.clickBaseUrl || fallbackClick).trim().replace(/\/+$/, "");
  if (clickBaseUrl && !/^https?:\/\//i.test(clickBaseUrl)) {
    clickBaseUrl = fallbackClick;
  }
  const openUrlOnTap = src.openUrlOnTap === true;
  const openTarget = src.openTarget === "browser" ? "browser" : "ios_app";
  return {
    enabled: Boolean(src.enabled),
    provider: "ntfy",
    serverUrl,
    topic,
    token,
    mode,
    clickBaseUrl,
    openUrlOnTap,
    openTarget,
  };
}

function sanitizeNtfyActions(actions) {
  if (!Array.isArray(actions)) return [];
  const FORBIDDEN_HEADERS = new Set(["authorization", "x-cluster-token", "cookie"]);
  const out = [];
  for (const item of actions) {
    if (out.length >= 3) break;
    if (!item || typeof item !== "object") continue;
    const actionType = String(item.action || "").trim().toLowerCase();
    const label = truncateSnippet(item.label || "", 48);
    const url = String(item.url || "").trim();
    if (!label) continue;
    if (actionType === "view") {
      if (!isValidNtfyViewUrl(url)) continue;
      const entry = { action: "view", label, url };
      if (item.clear === true) entry.clear = true;
      out.push(entry);
      continue;
    }
    if (actionType === "http") {
      if (!/^https?:\/\//i.test(url)) continue;
      const rawMethod = String(item.method || "POST").trim().toUpperCase();
      const method = ["GET", "POST", "PUT"].includes(rawMethod) ? rawMethod : "POST";
      const entry = { action: "http", label, url, method };
      if (item.headers && typeof item.headers === "object" && !Array.isArray(item.headers)) {
        const cleanHeaders = {};
        for (const [k, v] of Object.entries(item.headers)) {
          const cleanKey = String(k || "").trim();
          if (!cleanKey || FORBIDDEN_HEADERS.has(cleanKey.toLowerCase())) continue;
          if (v === undefined || v === null) continue;
          cleanHeaders[cleanKey] = String(v).slice(0, 512);
        }
        if (Object.keys(cleanHeaders).length) entry.headers = cleanHeaders;
      }
      if (typeof item.body === "string" && item.body.length) {
        entry.body = item.body.slice(0, 1024);
      }
      if (item.clear === true) entry.clear = true;
      out.push(entry);
    }
  }
  return out;
}

async function sendNtfyNotification({
  serverUrl = DEFAULT_NTFY_SERVER_URL,
  topic,
  token = "",
  title = "Pocket Cloud AGY",
  message = "",
  priority = 3,
  tags = ["robot"],
  clickUrl = "",
  actions = null,
  fetchImpl = global.fetch,
  timeoutMs = 5000,
} = {}) {
  const cleanTopic = String(topic || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "")
    .slice(0, 64);
  const cleanServer = String(serverUrl || DEFAULT_NTFY_SERVER_URL).trim().replace(/\/+$/, "");
  if (!cleanTopic) {
    return { ok: false, error: "No ntfy topic configured" };
  }
  if (!/^https?:\/\//i.test(cleanServer)) {
    return { ok: false, error: "Invalid ntfy server URL" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, error: "Fetch API unavailable" };
  }

  const body = {
    topic: cleanTopic,
    title: truncateSnippet(title || "Pocket Cloud AGY", 120),
    message: String(message || "Turn finished.").slice(0, 1000),
    priority: Number(priority) || 3,
    tags: Array.isArray(tags) ? tags.map((t) => String(t)).filter(Boolean) : [],
  };
  if (clickUrl && isValidNtfyViewUrl(String(clickUrl))) {
    body.click = String(clickUrl);
  }
  const cleanActions = sanitizeNtfyActions(actions);
  if (cleanActions.length) {
    body.actions = cleanActions;
  }

  const headers = { "Content-Type": "application/json" };
  if (token && String(token).trim()) {
    headers.Authorization = `Bearer ${String(token).trim()}`;
  }

  try {
    const opts = {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    };
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" && timeoutMs > 0) {
      opts.signal = AbortSignal.timeout(timeoutMs);
    }
    const res = await fetchImpl(`${cleanServer}/`, opts);
    if (!res || !res.ok) {
      const status = res ? res.status : 0;
      let errText = `HTTP ${status}`;
      if (res && typeof res.text === "function") {
        const txt = await res.text().catch(() => "");
        if (txt) errText = `${errText}: ${txt.slice(0, 160)}`;
      }
      return { ok: false, status, error: errText };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

function matchesPushAttentionMode(mode, attentionKind) {
  if (mode === "attention") {
    return ["error", "permission", "question", "plan"].includes(attentionKind);
  }
  return ["error", "permission", "question", "plan", "completed"].includes(attentionKind);
}

function shouldSendPushForAttention(pushCfg, attentionKind) {
  if (!pushCfg || !pushCfg.enabled || !pushCfg.topic) return false;
  return matchesPushAttentionMode(pushCfg.mode, attentionKind);
}

function buildPushPayloadForSession(session, attention, pushCfg) {
  const kind = (attention && attention.attentionKind) || "completed";
  const isUrgent = ["error", "permission", "question", "plan"].includes(kind);
  const tags =
    kind === "error" || kind === "permission"
      ? ["warning", "robot"]
      : kind === "question" || kind === "plan"
        ? ["question", "robot"]
        : ["white_check_mark", "robot"];
  const label = (attention && attention.attentionLabel) || "Reply ready";
  const sessTitle = truncateSnippet((session && session.title) || "Session", 52);
  const wsPrefix = session && session.workspaceName ? `[${session.workspaceName}] ` : "";
  const snippet = (attention && attention.attentionSnippet) || "Turn finished.";
  const clickBase = pushCfg && pushCfg.clickBaseUrl ? String(pushCfg.clickBaseUrl).replace(/\/+$/, "") : "";
  const sessionId = (session && session.id) || "";
  const sessionSuffix = sessionId ? `?session=${encodeURIComponent(sessionId)}` : "";
  const browserUrl = clickBase ? `${clickBase}/#agy${sessionSuffix}` : "";
  const openTarget = pushCfg && pushCfg.openTarget === "browser" ? "browser" : "ios_app";
  const ntfyTargetUrl =
    openTarget === "browser"
      ? browserUrl
      : buildPocketCloudAppDeepLink({ clickBaseUrl: clickBase, tab: "agy", sessionId });
  const actionLabel = openTarget === "browser" ? "Open AGY" : "Open in Pocket Cloud";
  const openUrlOnTap = Boolean(pushCfg && pushCfg.openUrlOnTap === true);
  return {
    priority: isUrgent ? 4 : 3,
    tags,
    title: `AGY ${label}: ${sessTitle}`,
    message: `${wsPrefix}${snippet}`,
    clickUrl: openUrlOnTap ? ntfyTargetUrl : "",
    actions: !openUrlOnTap && ntfyTargetUrl ? [{ action: "view", label: actionLabel, url: ntfyTargetUrl, clear: true }] : null,
    targetUrl: `/#agy${sessionSuffix}`,
    sessionId,
  };
}

function isRecoverableRunError(errorText) {
  const text = String(errorText || "").trim();
  if (!text) return true;
  return !/Action required higher permission|Unauthorized|Forbidden|\b401\b|\b403\b|quota|rate limit|not found|invalid argument|unknown flag|cancelled/i.test(
    text
  );
}

const DEFAULT_ECONOMY_CONFIG = Object.freeze({
  mode: "auto", // "auto" | "on" | "off"
  geminiLowPct: 20,
  geminiCriticalPct: 10,
  claudeMinPct: 25,
  crossPoolFallback: true,
});

function normalizeEconomyConfig(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawMode = String(src.mode || DEFAULT_ECONOMY_CONFIG.mode).trim().toLowerCase();
  const mode = ["auto", "on", "off"].includes(rawMode) ? rawMode : DEFAULT_ECONOMY_CONFIG.mode;
  const clampPct = (v, fb) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fb;
    return Math.max(0, Math.min(100, Math.round(n)));
  };
  return {
    mode,
    geminiLowPct: clampPct(src.geminiLowPct, DEFAULT_ECONOMY_CONFIG.geminiLowPct),
    geminiCriticalPct: clampPct(src.geminiCriticalPct, DEFAULT_ECONOMY_CONFIG.geminiCriticalPct),
    claudeMinPct: clampPct(src.claudeMinPct, DEFAULT_ECONOMY_CONFIG.claudeMinPct),
    crossPoolFallback: src.crossPoolFallback !== undefined ? Boolean(src.crossPoolFallback) : DEFAULT_ECONOMY_CONFIG.crossPoolFallback,
  };
}

function createAgyCore({
  clusterDir,
  homeDir,
  nodeId,
  getClusterContext = null,
  log = console.log,
  fetchImpl = null,
  appDataDir = null,
  stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
  toolStallTimeoutMs = DEFAULT_TOOL_STALL_TIMEOUT_MS,
  stallCheckIntervalMs = DEFAULT_STALL_CHECK_INTERVAL_MS,
  resultExitGraceMs = DEFAULT_RESULT_EXIT_GRACE_MS,
  autoRecoverDelayMs = DEFAULT_AUTO_RECOVER_DELAY_MS,
  listProcessesImpl = null,
  killPidImpl = null,
  enableOrphanReap = true,
  harness = null,
  harnessRegistry = null,
} = {}) {
  const resolvedHome = homeDir || os.homedir() || "/tmp";
  const resolvedClusterDir = clusterDir || path.join(resolvedHome, ".cluster");
  const sessionsFile = path.join(resolvedClusterDir, "agy-sessions.json");
  const queueFile = path.join(resolvedClusterDir, "agy-queue.json");
  const usageFile = path.join(resolvedClusterDir, "agy-usage.json");
  const prefsFile = path.join(resolvedClusterDir, "agy-prefs.json");
  const activeRunsFile = path.join(resolvedClusterDir, "agy-active-runs.json");
  const registry = harnessRegistry || defaultHarnessRegistry;
  const webPush = createWebPushManager({
    clusterDir: resolvedClusterDir,
    fetchImpl: fetchImpl || global.fetch,
    log,
  });

  const cachedVersionByDriver = new Map();
  const cachedModelsByDriver = new Map();
  let cachedWorkspaces = null;
  let lastWorkspacesMs = 0;
  let cachedUsage = loadUsageCache();
  let usageInvalidated = false;
  let usageInFlight = null;
  const usageBreakdownTracker = createUsageBreakdownTracker({
    homeDir: resolvedHome,
    clusterDir: resolvedClusterDir,
  });

  let pendingAutoResumeIds = [];
  let autoResumeTimer = null;
  let isShuttingDown = false;
  const runs = new Map();
  const recoverTimers = new Map();
  const runEventListeners = new Set();
  const harnessChangeListeners = new Set();
  const recentCustomPushes = new Map();
  let queuePumpActive = false;

  let sessions = loadSessions();
  let queue = loadQueue();
  let prefs = loadPrefs();

  function onRunEvent(fn) {
    if (typeof fn !== "function") return () => {};
    runEventListeners.add(fn);
    return () => {
      runEventListeners.delete(fn);
    };
  }

  function onHarnessChange(fn) {
    if (typeof fn !== "function") return () => {};
    harnessChangeListeners.add(fn);
    return () => {
      harnessChangeListeners.delete(fn);
    };
  }

  function loadPrefs() {
    const raw = readJsonSafe(prefsFile, {});
    return {
      defaultWorkSessionId: raw && typeof raw.defaultWorkSessionId === "string" ? raw.defaultWorkSessionId : null,
      harness: raw && typeof raw.harness === "string" && raw.harness.trim() ? raw.harness.trim().toLowerCase() : null,
      push: normalizePushConfig(raw && raw.push, resolveDefaultPushClickBaseUrl(resolvedClusterDir)),
      economy: normalizeEconomyConfig(raw && raw.economy),
      updatedAt: raw && raw.updatedAt ? raw.updatedAt : null,
    };
  }

  function getActiveHarnessId() {
    return prefs.harness || harness || process.env.POCKET_CLOUD_HARNESS || "agy";
  }

  function getActiveDriver() {
    return registry.resolveDriver(getActiveHarnessId(), { homeDir: resolvedHome });
  }

  function getDriverForSession(session = null, requestedHarness = null) {
    if (requestedHarness && String(requestedHarness).trim()) {
      return registry.resolveDriver(String(requestedHarness).trim(), { homeDir: resolvedHome });
    }
    if (session && session.conversationId && session.harness) {
      return registry.resolveDriver(session.harness, { homeDir: resolvedHome });
    }
    if (session && session.conversationId && !session.harness) {
      return registry.resolveDriver("agy", { homeDir: resolvedHome });
    }
    return getActiveDriver();
  }

  function getEconomyConfig() {
    return normalizeEconomyConfig(prefs.economy);
  }

  function updateEconomyConfig(patch = {}) {
    const prev = getEconomyConfig();
    const input = patch && typeof patch === "object" ? patch : {};
    prefs.economy = normalizeEconomyConfig({ ...prev, ...input });
    savePrefs();
    return getEconomyStatus();
  }

  function extractPoolQuotaPcts(usageObj) {
    const groups = usageObj && Array.isArray(usageObj.groups) ? usageObj.groups : [];
    let geminiWeeklyPct = null;
    let gemini5hPct = null;
    let claudeWeeklyPct = null;
    let claude5hPct = null;

    for (const g of groups) {
      const name = String((g && g.name) || "");
      const modelsJoined = Array.isArray(g && g.models) ? g.models.join(" ") : "";
      const hay = `${name} ${modelsJoined}`;
      const isGemini = /gemini/i.test(hay);
      const isClaude = /claude|opus|sonnet/i.test(hay);
      for (const b of (g && Array.isArray(g.buckets) ? g.buckets : [])) {
        const pct = Number(b && b.remainingPct);
        if (!Number.isFinite(pct)) continue;
        const win = String((b && b.window) || "").toLowerCase();
        const bid = String((b && b.id) || "").toLowerCase();
        const isWeekly = win === "weekly" || bid.includes("weekly");
        const is5h = win === "5h" || bid.includes("5h");
        if (isGemini && isWeekly) geminiWeeklyPct = pct;
        else if (isGemini && is5h) gemini5hPct = pct;
        else if (isClaude && isWeekly) claudeWeeklyPct = pct;
        else if (isClaude && is5h) claude5hPct = pct;
      }
    }
    return { geminiWeeklyPct, gemini5hPct, claudeWeeklyPct, claude5hPct };
  }

  function getEconomyStatus() {
    const cfg = getEconomyConfig();
    const { geminiWeeklyPct, gemini5hPct, claudeWeeklyPct, claude5hPct } = extractPoolQuotaPcts(cachedUsage);
    const active = Boolean(
      cfg.mode === "on" ||
        (cfg.mode === "auto" && geminiWeeklyPct !== null && geminiWeeklyPct <= cfg.geminiLowPct)
    );
    const critical = Boolean(geminiWeeklyPct !== null && geminiWeeklyPct <= cfg.geminiCriticalPct);
    const claudeHealthy = Boolean(
      cfg.crossPoolFallback && claudeWeeklyPct !== null && claudeWeeklyPct >= cfg.claudeMinPct
    );
    const defModel = getAgyDefaultModel();

    const tiers = getModelTiers();
    let recommendedChatModel = defModel;
    let recommendedFastModel = tiers.economyFast;
    let reason = "normal_quota";

    if (active) {
      if (claudeHealthy) {
        recommendedChatModel = tiers.economyClaudeChat;
        recommendedFastModel = tiers.economyClaudeFast;
        reason = cfg.mode === "on" ? "manual_economy_cross_pool" : "gemini_low_cross_pool_claude";
      } else {
        recommendedChatModel = tiers.economyChat;
        recommendedFastModel = tiers.economyFast;
        reason = cfg.mode === "on" ? "manual_economy_downshift" : "gemini_low_downshift";
      }
    }

    return {
      mode: cfg.mode,
      active,
      critical,
      claudeHealthy,
      geminiLowPct: cfg.geminiLowPct,
      geminiCriticalPct: cfg.geminiCriticalPct,
      claudeMinPct: cfg.claudeMinPct,
      crossPoolFallback: cfg.crossPoolFallback,
      geminiWeeklyPct,
      gemini5hPct,
      claudeWeeklyPct,
      claude5hPct,
      recommendedChatModel,
      recommendedFastModel,
      reason,
      usageFetchedAt: cachedUsage ? cachedUsage.fetchedAt : null,
    };
  }

  function resolveModelForQuota({ requestedModel, taskTier = "chat", forceModel = false, driver = getActiveDriver() } = {}) {
    const defModel = getAgyDefaultModel(driver);
    const rawModel = String(requestedModel || defModel).trim() || defModel;
    if (forceModel || !driver || driver.id !== "agy") {
      return { model: rawModel, downshifted: false, originalModel: rawModel, reason: "passthrough" };
    }
    const economy = getEconomyStatus();
    if (!economy.active) {
      return { model: rawModel, downshifted: false, originalModel: rawModel, reason: "economy_inactive" };
    }

    const isHeavyGemini = isHeavyGeminiModel(rawModel);
    const isFastGemini = isFastGeminiModel(rawModel);
    const tier = taskTier === "fast" || taskTier === "background" ? "fast" : "chat";

    if (isHeavyGemini) {
      const target = tier === "fast" ? economy.recommendedFastModel : economy.recommendedChatModel;
      return {
        model: target,
        downshifted: target !== rawModel,
        originalModel: rawModel,
        reason: economy.reason,
      };
    }

    if (isFastGemini && (economy.critical || economy.mode === "on") && economy.claudeHealthy) {
      const target = economy.recommendedFastModel;
      return {
        model: target,
        downshifted: target !== rawModel,
        originalModel: rawModel,
        reason: `${economy.reason}_preserve_gemini`,
      };
    }

    return { model: rawModel, downshifted: false, originalModel: rawModel, reason: "no_rule_match" };
  }

  function getAgyDefaultModel(driver = getActiveDriver()) {
    return (driver && driver.defaultModel) || DEFAULT_MODEL;
  }

  function savePrefs() {
    prefs.updatedAt = new Date().toISOString();
    try {
      writeJsonAtomic(prefsFile, prefs);
    } catch (err) {
      log(`[agy-core] failed saving prefs: ${err.message}`);
    }
  }

  function getPushConfig() {
    const defaultClickBaseUrl = resolveDefaultPushClickBaseUrl(resolvedClusterDir);
    const p = normalizePushConfig(prefs.push, defaultClickBaseUrl);
    const webStatus = webPush.getStatus();
    return {
      enabled: p.enabled,
      provider: p.provider,
      serverUrl: p.serverUrl,
      topic: p.topic,
      hasToken: Boolean(p.token),
      mode: p.mode,
      clickBaseUrl: p.clickBaseUrl,
      defaultClickBaseUrl,
      openUrlOnTap: Boolean(p.openUrlOnTap),
      openTarget: p.openTarget,
      subscribeUrl: p.topic ? `${p.serverUrl}/${p.topic}` : "",
      webPush: {
        publicKey: webStatus.publicKey,
        subscriptionCount: webStatus.subscriptionCount,
      },
    };
  }

  function updatePushConfig(patch = {}) {
    const defaultClickBaseUrl = resolveDefaultPushClickBaseUrl(resolvedClusterDir);
    const prev = normalizePushConfig(prefs.push, defaultClickBaseUrl);
    const input = patch && typeof patch === "object" ? { ...patch } : {};
    if (input.clearToken === true) {
      input.token = "";
    } else if (typeof input.token !== "string" || input.token === "") {
      input.token = prev.token;
    }
    if (input.generateTopic === true) {
      input.topic = `pocket-cloud-agy-${crypto.randomBytes(6).toString("hex")}`;
    }
    prefs.push = normalizePushConfig({ ...prev, ...input }, defaultClickBaseUrl);
    savePrefs();
    return { ok: true, push: getPushConfig() };
  }

  async function sendTestPush(overrides = {}) {
    const defaultClickBaseUrl = resolveDefaultPushClickBaseUrl(resolvedClusterDir);
    const prev = normalizePushConfig(prefs.push, defaultClickBaseUrl);
    const ov = overrides && typeof overrides === "object" ? overrides : {};
    const merged = normalizePushConfig({
      ...prev,
      ...(typeof ov.serverUrl === "string" && ov.serverUrl.trim() ? { serverUrl: ov.serverUrl } : {}),
      ...(typeof ov.topic === "string" && ov.topic.trim() ? { topic: ov.topic } : {}),
      ...(typeof ov.token === "string" && ov.token.trim() ? { token: ov.token } : {}),
      ...(typeof ov.clickBaseUrl === "string" ? { clickBaseUrl: ov.clickBaseUrl } : {}),
      ...(ov.openUrlOnTap !== undefined ? { openUrlOnTap: Boolean(ov.openUrlOnTap) } : {}),
      ...(ov.openTarget === "browser" || ov.openTarget === "ios_app" ? { openTarget: ov.openTarget } : {}),
      enabled: true,
    }, defaultClickBaseUrl);

    const hasWebPushSubs = webPush.getStatus().subscriptionCount > 0;
    const webPushPromise = hasWebPushSubs
      ? webPush.sendToAll({
          title: "Pocket Cloud AGY — Test Alert",
          body: "Single-tab push notifications are connected!",
          url: "/#agy",
          tag: "agy-test",
          app: "agy",
          data: { url: "/#agy", app: "agy" },
        })
      : null;

    if (!merged.topic) {
      if (webPushPromise) {
        const webPushRes = await webPushPromise;
        return { ok: webPushRes.sent > 0, webPush: webPushRes, ...(webPushRes.sent > 0 ? {} : { error: "Web Push failed and no ntfy topic configured" }) };
      }
      return { ok: false, error: "No ntfy topic configured" };
    }
    const browserUrl = merged.clickBaseUrl ? `${merged.clickBaseUrl}/#agy` : "";
    const targetUrl =
      merged.openTarget === "browser"
        ? browserUrl
        : buildPocketCloudAppDeepLink({ clickBaseUrl: merged.clickBaseUrl, tab: "agy" });
    const actionLabel = merged.openTarget === "browser" ? "Open AGY" : "Open in Pocket Cloud";
    const clickUrl = merged.openUrlOnTap ? targetUrl : "";
    const actions = !merged.openUrlOnTap && targetUrl ? [{ action: "view", label: actionLabel, url: targetUrl, clear: true }] : null;
    const [ntfyRes, webPushRes] = await Promise.all([
      sendNtfyNotification({
        serverUrl: merged.serverUrl,
        topic: merged.topic,
        token: merged.token,
        title: "Pocket Cloud AGY — Test Alert",
        message: "iPhone push notifications are connected!",
        priority: 3,
        tags: ["white_check_mark", "iphone"],
        clickUrl,
        actions,
        fetchImpl: fetchImpl || global.fetch,
      }),
      webPushPromise || Promise.resolve(null),
    ]);
    if (webPushRes && !ntfyRes.ok && webPushRes.sent > 0) {
      return { ok: true, status: ntfyRes.status, webPush: webPushRes, ntfyError: ntfyRes.error };
    }
    return webPushRes ? { ...ntfyRes, webPush: webPushRes } : ntfyRes;
  }

  async function sendCustomPush({
    title = "Pocket Cloud",
    message = "",
    priority = 3,
    tags = [],
    clickUrl = "",
    targetUrl = "",
    app = "pocket-call",
    data = null,
    actions = null,
    topicOverride = "",
    serverUrlOverride = "",
    tokenOverride = "",
    force = false,
  } = {}) {
    const defaultClickBaseUrl = resolveDefaultPushClickBaseUrl(resolvedClusterDir);
    const merged = normalizePushConfig(prefs.push, defaultClickBaseUrl);
    const hasWebPushSubs = webPush.getStatus().subscriptionCount > 0;
    if (!merged.enabled && !force && !hasWebPushSubs) {
      return {
        ok: false,
        skipped: true,
        error: "Push notifications are disabled",
        clickBaseUrl: merged.clickBaseUrl,
        openUrlOnTap: merged.openUrlOnTap,
      };
    }
    const topic = String(topicOverride || merged.topic || "").trim();
    const serverUrl = String(serverUrlOverride || merged.serverUrl || "").trim();
    const token = String(tokenOverride || merged.token || "").trim();
    if (!topic && !hasWebPushSubs) {
      return {
        ok: false,
        error: "No ntfy topic configured",
        clickBaseUrl: merged.clickBaseUrl,
        openUrlOnTap: merged.openUrlOnTap,
      };
    }
    const cleanTitle = title || "Pocket Cloud";
    const cleanMessage = message || "";
    const dedupeKey = `${topic || "webpush"}|${cleanTitle}|${cleanMessage}`;
    const nowMs = Date.now();
    if (!force) {
      const prevMs = recentCustomPushes.get(dedupeKey) || 0;
      if (nowMs - prevMs < 30000) {
        return {
          ok: true,
          deduplicated: true,
          topic,
          clickBaseUrl: merged.clickBaseUrl,
          openUrlOnTap: merged.openUrlOnTap,
        };
      }
    }
    recentCustomPushes.set(dedupeKey, nowMs);
    if (recentCustomPushes.size > 100) {
      for (const [k, ts] of recentCustomPushes.entries()) {
        if (nowMs - ts >= 30000) recentCustomPushes.delete(k);
      }
    }

    const resolvedWebTarget = String(targetUrl || clickUrl || "/#agy");
    const webPushPromise = hasWebPushSubs
      ? webPush.sendToAll({
          title: cleanTitle,
          body: cleanMessage,
          url: resolvedWebTarget,
          tag: `${app || "pocket-cloud"}-${cleanTitle.slice(0, 24)}`,
          app: app || "pocket-call",
          urgency: Number(priority) >= 4 ? "high" : "normal",
          data: { ...(data && typeof data === "object" ? data : {}), url: resolvedWebTarget, app: app || "pocket-call" },
        })
      : Promise.resolve(null);

    if (!merged.enabled && !force) {
      const webPushRes = await webPushPromise;
      return {
        ok: Boolean(webPushRes && webPushRes.sent > 0),
        topic: "",
        clickBaseUrl: merged.clickBaseUrl,
        openUrlOnTap: merged.openUrlOnTap,
        webPush: webPushRes,
      };
    }

    let effectiveClickUrl = clickUrl;
    let effectiveActions = actions;
    if (merged.openTarget === "ios_app") {
      let baseOrigin = "";
      try {
        if (merged.clickBaseUrl) baseOrigin = new URL(merged.clickBaseUrl).origin;
      } catch {}
      const matchesClusterBase = (raw) => {
        if (!raw || !/^https?:\/\//i.test(String(raw))) return false;
        if (!baseOrigin) return false;
        try {
          return new URL(String(raw)).origin === baseOrigin;
        } catch {
          return false;
        }
      };
      const defaultTab = app === "pocket-call" ? "call" : "";
      if (matchesClusterBase(effectiveClickUrl)) {
        effectiveClickUrl = wrapUrlForPocketCloudApp(effectiveClickUrl, {
          clickBaseUrl: merged.clickBaseUrl,
          tab: defaultTab,
        });
      }
      if (Array.isArray(effectiveActions)) {
        effectiveActions = effectiveActions.map((act) => {
          if (act && act.action === "view" && matchesClusterBase(act.url)) {
            return {
              ...act,
              url: wrapUrlForPocketCloudApp(act.url, {
                clickBaseUrl: merged.clickBaseUrl,
                tab: defaultTab,
              }),
            };
          }
          return act;
        });
      }
    }

    const [res, webPushRes] = await Promise.all([
      topic
        ? sendNtfyNotification({
            serverUrl,
            topic,
            token,
            title: cleanTitle,
            message: cleanMessage,
            priority,
            tags,
            clickUrl: effectiveClickUrl,
            actions: effectiveActions,
            fetchImpl: fetchImpl || global.fetch,
          })
        : Promise.resolve({ ok: false, error: "No ntfy topic configured" }),
      webPushPromise,
    ]);
    const combinedOk = Boolean((res && res.ok) || (webPushRes && webPushRes.sent > 0));
    return {
      ...res,
      ok: combinedOk,
      topic,
      clickBaseUrl: merged.clickBaseUrl,
      openUrlOnTap: merged.openUrlOnTap,
      openTarget: merged.openTarget,
      ...(webPushRes ? { webPush: webPushRes } : {}),
    };
  }

  function getDefaultSessionId() {
    if (!prefs.defaultWorkSessionId) return null;
    const found = sessions.find((s) => s && s.id === prefs.defaultWorkSessionId && !s.userHidden);
    return found ? found.id : null;
  }

  function getDefaultSession() {
    const id = getDefaultSessionId();
    if (!id) return null;
    const found = sessions.find((s) => s && s.id === id);
    return found ? summarizeSession(found) : null;
  }

  function setDefaultSession(id) {
    if (!id) {
      prefs.defaultWorkSessionId = null;
      savePrefs();
      return { ok: true, defaultSessionId: null, session: null };
    }
    const found = sessions.find((s) => s && s.id === String(id).trim());
    if (!found) {
      return { ok: false, notFound: true };
    }
    if (found.userHidden) {
      delete found.userHidden;
      delete found.hiddenAt;
      saveSessions();
    }
    prefs.defaultWorkSessionId = found.id;
    savePrefs();
    return { ok: true, defaultSessionId: found.id, session: summarizeSession(found) };
  }

  const uploadsDir = path.join(resolvedClusterDir, "agy-uploads");
  const ALLOWED_IMAGE_MIME = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
  };
  const MAX_UPLOAD_IMAGES = 8;
  const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
  try {
    fs.mkdirSync(uploadsDir, { recursive: true });
  } catch {}

  function cleanupUploadsForKey(key) {
    const safeKey = String(key || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safeKey) return;
    const baseDir = path.resolve(uploadsDir);
    const targetDir = path.resolve(uploadsDir, safeKey);
    if (!targetDir.startsWith(baseDir + path.sep)) return;
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
    } catch {}
  }

  function detectRasterImageMime(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
    if (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return "image/png";
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return "image/jpeg";
    }
    if (buf.length >= 6) {
      const hdr6 = buf.slice(0, 6).toString("ascii");
      if (hdr6 === "GIF87a" || hdr6 === "GIF89a") return "image/gif";
    }
    if (
      buf.length >= 12 &&
      buf.slice(0, 4).toString("ascii") === "RIFF" &&
      buf.slice(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
    return null;
  }

  function saveUploadedImages(sessionId, rawImages) {
    if (!Array.isArray(rawImages) || !rawImages.length) return [];
    const safeSessionId = String(sessionId || "shared").replace(/[^a-zA-Z0-9_-]/g, "");
    const sessionDir = path.join(uploadsDir, safeSessionId);
    try { fs.mkdirSync(sessionDir, { recursive: true }); } catch {}
    const baseUploadsResolved = path.resolve(uploadsDir);
    const sessionDirResolved = path.resolve(sessionDir);

    const saved = [];
    for (let idx = 0; idx < rawImages.length && saved.length < MAX_UPLOAD_IMAGES; idx += 1) {
      const item = rawImages[idx];
      try {
        // Reuse/copy already-staged descriptors only when strictly inside uploadsDir
        if (item && typeof item === "object" && typeof item.path === "string" && item.path) {
          const srcResolved = path.resolve(item.path);
          if (srcResolved.startsWith(baseUploadsResolved + path.sep) && fs.existsSync(srcResolved)) {
            const st = fs.statSync(srcResolved);
            if (st.isFile() && st.size > 0 && st.size <= MAX_UPLOAD_BYTES) {
              const rawExt = path.extname(srcResolved).toLowerCase();
              const mimeFromItem = String(item.type || "").toLowerCase().trim();
              const allowedExt =
                ALLOWED_IMAGE_MIME[mimeFromItem] ||
                ([".jpg", ".png", ".webp", ".gif"].includes(rawExt) ? rawExt : rawExt === ".jpeg" ? ".jpg" : null);
              if (!allowedExt) continue;
              const mimeType =
                ALLOWED_IMAGE_MIME[mimeFromItem] ? (mimeFromItem === "image/jpg" ? "image/jpeg" : mimeFromItem) :
                allowedExt === ".jpg" ? "image/jpeg" :
                allowedExt === ".webp" ? "image/webp" :
                allowedExt === ".gif" ? "image/gif" : "image/png";
              let diskName = path.basename(srcResolved);
              let targetPath = srcResolved;
              if (path.dirname(srcResolved) !== sessionDirResolved) {
                diskName = `img-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}-${path.basename(srcResolved)}`;
                targetPath = path.join(sessionDir, diskName);
                fs.copyFileSync(srcResolved, targetPath);
              }
              saved.push({
                name: String(item.name || diskName),
                fileName: diskName,
                path: targetPath,
                size: st.size,
                type: mimeType,
                url: `/api/agy/uploads/${encodeURIComponent(safeSessionId)}/${encodeURIComponent(diskName)}`,
              });
            }
          }
          continue;
        }

        let rawData = "";
        let origName = `image-${Date.now()}-${idx + 1}`;
        let mimeType = "";

        if (typeof item === "string") {
          rawData = item;
        } else if (item && typeof item === "object") {
          rawData = typeof item.data === "string" ? item.data : typeof item.dataUrl === "string" ? item.dataUrl : "";
          if (item.name) origName = String(item.name);
          if (item.type) mimeType = String(item.type).toLowerCase().trim();
        }
        if (!rawData) continue;

        let buf = null;
        if (rawData.startsWith("data:")) {
          const commaIdx = rawData.indexOf(",");
          if (commaIdx < 0) continue;
          const header = rawData.slice(0, commaIdx);
          const m = header.match(/^data:([^;,]+)(?:;[^,]*)?;base64$/i);
          if (!m) continue;
          mimeType = m[1].toLowerCase().trim();
          if (!ALLOWED_IMAGE_MIME[mimeType]) continue;
          const b64 = rawData.slice(commaIdx + 1).replace(/\s+/g, "");
          if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/=]+$/.test(b64)) continue;
          buf = Buffer.from(b64, "base64");
        } else {
          const cleanB64 = rawData.replace(/\s+/g, "");
          if (cleanB64.length < 8 || cleanB64.length % 4 !== 0 || !/^[A-Za-z0-9+/=]+$/.test(cleanB64)) continue;
          if (mimeType && !ALLOWED_IMAGE_MIME[mimeType]) continue;
          buf = Buffer.from(cleanB64, "base64");
        }

        if (!buf || !buf.length || buf.length > MAX_UPLOAD_BYTES) continue;
        const detectedMime = detectRasterImageMime(buf);
        if (!detectedMime || !ALLOWED_IMAGE_MIME[detectedMime]) continue;
        const canonicalMime = detectedMime;
        const canonicalExt = ALLOWED_IMAGE_MIME[canonicalMime];

        const baseName = path.basename(origName).replace(/[^a-zA-Z0-9._-]/g, "_");
        const stem = baseName.replace(/\.[^.]+$/, "") || `image-${idx + 1}`;
        const normalizedOrig = `${stem}${canonicalExt}`;
        const diskName = `img-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}-${normalizedOrig}`;
        const targetPath = path.join(sessionDir, diskName);

        fs.writeFileSync(targetPath, buf, { mode: 0o600 });
        saved.push({
          name: origName.includes(".") ? `${origName.replace(/\.[^.]+$/, "")}${canonicalExt}` : normalizedOrig,
          fileName: diskName,
          path: targetPath,
          size: buf.length,
          type: canonicalMime,
          url: `/api/agy/uploads/${encodeURIComponent(safeSessionId)}/${encodeURIComponent(diskName)}`,
        });
      } catch {}
    }
    return saved;
  }

  function getUploadFilePath(sessionId, fileName) {
    if (!sessionId || !fileName) return null;
    const safeSessionId = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, "");
    const safeFileName = path.basename(String(fileName));
    if (!safeSessionId || !safeFileName || safeFileName === "." || safeFileName === "..") return null;
    const baseDir = path.resolve(uploadsDir);
    const fullPath = path.resolve(uploadsDir, safeSessionId, safeFileName);
    if (!fullPath.startsWith(baseDir + path.sep)) return null;
    if (!fs.existsSync(fullPath)) return null;
    return fullPath;
  }

  function loadUsageCache() {
    const raw = readJsonSafe(usageFile, null);
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.groups)) return null;
    const parsedMs = raw.fetchedAt ? Date.parse(raw.fetchedAt) : NaN;
    const fetchedAtMs = Number.isFinite(parsedMs) ? parsedMs : 0;
    return {
      description: String(raw.description || ""),
      groups: raw.groups,
      summary: raw.summary || null,
      rawText: String(raw.rawText || ""),
      fetchedAt: raw.fetchedAt || null,
      fetchedAtMs,
    };
  }

  function invalidateUsageCache() {
    usageInvalidated = true;
    usageBreakdownTracker.invalidate();
  }

  function getUsageBreakdown(force = false) {
    try {
      return usageBreakdownTracker.getBreakdown({ force, sessions, queue });
    } catch (err) {
      log(`[agy-core] failed computing usage breakdown: ${err && err.message ? err.message : err}`);
      return null;
    }
  }

  function loadSessions() {
    const raw = readJsonSafe(sessionsFile, []);
    if (!Array.isArray(raw)) return [];
    let dirty = false;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    for (const s of raw) {
      if (!s) continue;
      if (s.workspace && isDeployedAppsDir(path.resolve(s.workspace))) {
        try {
          const normalized = resolveWorkspace(s.workspace);
          if (normalized && normalized !== s.workspace) {
            s.workspace = normalized;
            s.workspaceName = path.basename(normalized);
            dirty = true;
          }
        } catch {}
      } else if (s.workspaceName === "pocket-call") {
        try {
          const normalized = resolveWorkspace("pocket-call");
          if (normalized && normalized !== s.workspace) {
            s.workspace = normalized;
            s.workspaceName = path.basename(normalized);
            dirty = true;
          }
        } catch {}
      }
      if (!Array.isArray(s.messages)) continue;
      let sessionTouched = false;
      let latestInterruptedMs = NaN;
      for (const m of s.messages) {
        if (m && m.role === "assistant" && m.status === "streaming") {
          const sessDriver = registry.resolveDriver(s.harness || "agy", { homeDir: resolvedHome });
          const recovered = s.conversationId && typeof sessDriver.recoverTranscript === "function"
            ? sessDriver.recoverTranscript({
                homeDir: resolvedHome,
                appDataDir,
                conversationId: s.conversationId,
                sinceIso: m.createdAt || s.updatedAt || null,
              })
            : { recovered: false };
          if (recovered.recovered) {
            const doneAt = recovered.createdAt || nowIso;
            m.text = recovered.text;
            m.status = "done";
            m.error = null;
            m.finishedAt = doneAt;
            m.recoveredFromTranscript = true;
            s.lastCompletedAt = doneAt;
            s.updatedAt = doneAt;
            dirty = true;
          } else {
            const mMs = Date.parse(m.createdAt || s.updatedAt || "");
            if (Number.isFinite(mMs)) {
              latestInterruptedMs = Number.isFinite(latestInterruptedMs) ? Math.max(latestInterruptedMs, mMs) : mMs;
            }
            m.status = "error";
            m.error = "Agent restarted while turn was running";
            m.finishedAt = m.finishedAt || nowIso;
            m.interruptedByRestart = true;
            sessionTouched = true;
          }
        }
      }
      const lastAssistantWithModel = [...s.messages].reverse().find((m) => m && m.role === "assistant" && m.model);
      if (lastAssistantWithModel) {
        const lastMsgIso = lastAssistantWithModel.finishedAt || lastAssistantWithModel.createdAt || "";
        const lastMsgMs = Date.parse(lastMsgIso);
        const sessUpdatedMs = Date.parse(s.updatedAt || "");
        if (Number.isFinite(lastMsgMs) && (!Number.isFinite(sessUpdatedMs) || lastMsgMs > sessUpdatedMs)) {
          if (lastAssistantWithModel.model !== s.model) {
            s.model = String(lastAssistantWithModel.model).trim();
          }
          s.updatedAt = lastMsgIso;
          dirty = true;
        }
      }
      if (sessionTouched) {
        const prevUpdatedMs = Date.parse(s.updatedAt || "");
        const refMs = Number.isFinite(latestInterruptedMs) ? latestInterruptedMs : prevUpdatedMs;
        if (AUTO_RESUME_ENABLED && s.id && Number.isFinite(refMs) && nowMs - refMs <= AUTO_RESUME_MAX_AGE_MS) {
          pendingAutoResumeIds.push(s.id);
        }
        s.lastCompletedAt = nowIso;
        s.updatedAt = nowIso;
        dirty = true;
      }
    }
    if (dirty) {
      try {
        writeJsonAtomic(sessionsFile, raw, true);
      } catch {}
    }
    return raw;
  }

  function saveSessions() {
    sessions.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    const activeInteractive = [];
    const hiddenSessions = [];
    const background = [];
    for (const s of sessions) {
      if (!s) continue;
      if (s.userHidden) hiddenSessions.push(s);
      else if (isBackgroundSession(s)) background.push(s);
      else activeInteractive.push(s);
    }
    const keptInteractive = activeInteractive.slice(0, MAX_SESSIONS);
    const keptHidden = hiddenSessions.slice(0, MAX_HIDDEN_SESSIONS);
    const keptBackground = background.slice(0, MAX_BACKGROUND_SESSIONS);
    const keptSet = new Set([...keptInteractive, ...keptHidden, ...keptBackground]);
    const evicted = sessions.filter((s) => s && !keptSet.has(s));
    sessions = [...keptInteractive, ...keptHidden, ...keptBackground].sort((a, b) =>
      String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
    );
    for (const s of evicted) {
      if (s && s.id) cleanupUploadsForKey(s.id);
    }
    try {
      writeJsonAtomic(sessionsFile, sessions, true);
    } catch (err) {
      log(`[agy-core] failed saving sessions: ${err.message}`);
    }
  }

  function loadQueue() {
    const raw = readJsonSafe(queueFile, []);
    if (!Array.isArray(raw)) return [];
    let dirty = false;
    for (const item of raw) {
      if (item && item.status === "running") {
        const attempts = Number(item.autoResumeCount || 0);
        if (AUTO_RESUME_ENABLED && attempts < AUTO_RESUME_MAX_ATTEMPTS) {
          item.status = "queued";
          item.autoResumeCount = attempts + 1;
          item.runId = null;
          item.startedAt = null;
          item.error = null;
        } else {
          item.status = "error";
          item.error = "Agent restarted while job was running";
          item.finishedAt = item.finishedAt || new Date().toISOString();
        }
        dirty = true;
      }
    }
    if (dirty) {
      try {
        writeJsonAtomic(queueFile, raw);
      } catch {}
    }
    return raw;
  }

  function saveQueue() {
    if (queue.length > MAX_QUEUE_ITEMS) queue = queue.slice(-MAX_QUEUE_ITEMS);
    try {
      writeJsonAtomic(queueFile, queue);
    } catch (err) {
      log(`[agy-core] failed saving queue: ${err.message}`);
    }
  }

  function buildChildEnv(driver = getActiveDriver()) {
    const target = driver || agyDriver;
    if (typeof target.buildChildEnv === "function") {
      return target.buildChildEnv({
        homeDir: resolvedHome,
        clusterRepoRoot: path.resolve(__dirname, ".."),
      });
    }
    return agentHarness.buildHarnessChildEnv({
      homeDir: resolvedHome,
      harnessId: target.id,
      clusterRepoRoot: path.resolve(__dirname, ".."),
    });
  }

  function resolveAgyBinary(driver = getActiveDriver()) {
    const target = driver || agyDriver;
    return target.resolveBinary({ homeDir: resolvedHome });
  }

  function getAgyVersion(driver = getActiveDriver()) {
    const target = driver || agyDriver;
    const resolved = resolveAgyBinary(target);
    if (!resolved) return null;
    const cacheKey = `${target.id}::${resolved.bin}`;
    if (cachedVersionByDriver.has(cacheKey)) {
      return cachedVersionByDriver.get(cacheKey);
    }
    let version = null;
    try {
      version = typeof target.getVersion === "function"
        ? target.getVersion({ homeDir: resolvedHome, resolved })
        : agentHarness.probeBinaryVersion(resolved, { env: buildChildEnv(target) });
    } catch {
      version = null;
    }
    cachedVersionByDriver.set(cacheKey, version);
    return version;
  }

  function isAvailable(driver = getActiveDriver()) {
    return Boolean(resolveAgyBinary(driver));
  }

  function getHarnessSummary(driver = getActiveDriver()) {
    const resolved = resolveAgyBinary(driver);
    return {
      id: driver.id,
      label: driver.label,
      installed: Boolean(resolved),
      binary: resolved ? resolved.bin : null,
      version: getAgyVersion(driver),
      defaultModel: getAgyDefaultModel(driver),
      capabilities: { ...(driver.capabilities || {}) },
    };
  }

  function listHarnesses() {
    const driver = getActiveDriver();
    return {
      ok: true,
      hostNodeId: nodeId,
      activeHarness: getActiveHarnessId(),
      resolvedHarness: driver.id,
      harnesses: registry.detectHarnesses({ homeDir: resolvedHome, activeId: driver.id }),
    };
  }

  function setActiveHarness(id) {
    const raw = id == null ? "" : String(id).trim().toLowerCase();
    if (!raw || raw === "default") {
      prefs.harness = null;
    } else if (raw === "auto" || registry.get(raw)) {
      prefs.harness = raw;
    } else {
      return { ok: false, error: `Unknown harness '${id}'` };
    }
    savePrefs();
    cachedModelsByDriver.clear();
    cachedUsage = null;
    usageInvalidated = true;
    const driver = getActiveDriver();
    for (const fn of harnessChangeListeners) {
      try { fn(driver.id, driver); } catch {}
    }
    return {
      ok: true,
      activeHarness: getActiveHarnessId(),
      resolvedHarness: driver.id,
      harness: getHarnessSummary(driver),
      harnesses: registry.detectHarnesses({ homeDir: resolvedHome, activeId: driver.id }),
      defaultModel: getAgyDefaultModel(driver),
    };
  }

  function listWorkspaces(force = false) {
    const now = Date.now();
    if (!force && cachedWorkspaces && now - lastWorkspacesMs < 30000) {
      return cachedWorkspaces;
    }
    const rootDir = process.env.AGY_WORKSPACES_ROOT || path.join(resolvedHome, "Documents", "Code");
    const found = new Map();
    const isProjectDir = (dirPath) => {
      for (const marker of [".git", "package.json", "Makefile", "pyproject.toml", "Cargo.toml"]) {
        if (fs.existsSync(path.join(dirPath, marker))) return true;
      }
      return false;
    };

    try {
      if (fs.existsSync(rootDir) && fs.statSync(rootDir).isDirectory()) {
        for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
          const full = path.join(rootDir, ent.name);
          if (isProjectDir(full)) {
            found.set(full, {
              name: ent.name,
              path: full,
              isGit: fs.existsSync(path.join(full, ".git")),
            });
          }
        }
      }
    } catch {}

    for (const extra of String(process.env.AGY_EXTRA_WORKSPACES || "").split(",")) {
      const clean = extra.trim();
      if (!clean) continue;
      const abs = path.resolve(clean);
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isDirectory() && !found.has(abs)) {
          found.set(abs, {
            name: path.basename(abs),
            path: abs,
            isGit: fs.existsSync(path.join(abs, ".git")),
          });
        }
      } catch {}
    }

    const list = Array.from(found.values()).sort((a, b) => a.name.localeCompare(b.name));
    if (!found.has(resolvedHome)) {
      list.push({ name: "General (Home ~)", path: resolvedHome, isGit: false });
    }
    cachedWorkspaces = list;
    lastWorkspacesMs = now;
    return list;
  }

  function findRepoWorkspaceForDeployedApp(appName) {
    if (!appName) return null;
    const workspaces = listWorkspaces();
    const byAppSubdir = workspaces.find(
      (w) => w.path && fs.existsSync(path.join(w.path, "apps", appName))
    );
    if (byAppSubdir) return byAppSubdir.path;
    const clusterRepo = workspaces.find(
      (w) =>
        w.name === "android-server-cluster-setup" ||
        w.name === "pocket-cloud" ||
        (w.path && fs.existsSync(path.join(w.path, "scripts", "clusterctl")))
    );
    return clusterRepo ? clusterRepo.path : null;
  }

  function isDeployedAppsDir(absPath) {
    const deployedRoot = path.resolve(resolvedHome, "apps");
    return absPath === deployedRoot || absPath.startsWith(deployedRoot + path.sep);
  }

  function resolveWorkspace(requested) {
    const workspaces = listWorkspaces();
    const fallback = workspaces[0].path;
    if (!requested || typeof requested !== "string") return fallback;
    const trimmed = requested.trim();
    if (!trimmed) return fallback;
    if (trimmed === "General (Home ~)") return resolvedHome;

    const byName = workspaces.find((w) => w.name === trimmed || w.path === trimmed);
    if (byName) return byName.path;

    const deployedCandidate = path.resolve(resolvedHome, "apps", trimmed);
    if (!path.isAbsolute(trimmed) && fs.existsSync(deployedCandidate)) {
      const mapped = findRepoWorkspaceForDeployedApp(trimmed);
      if (mapped) return mapped;
    }

    const homeRoot = path.resolve(resolvedHome);
    const abs = path.resolve(trimmed);
    if (abs !== homeRoot && !abs.startsWith(homeRoot + path.sep)) {
      throw new Error(`Workspace path must stay inside '${homeRoot}'`);
    }
    if (isDeployedAppsDir(abs)) {
      const mapped = findRepoWorkspaceForDeployedApp(path.basename(abs));
      if (mapped) return mapped;
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`Workspace '${trimmed}' does not exist`);
    }
    return abs;
  }

  async function listModels(force = false, harnessId = null) {
    const driver = harnessId ? registry.resolveDriver(harnessId, { homeDir: resolvedHome }) : getActiveDriver();
    const defModel = getAgyDefaultModel(driver);
    const now = Date.now();
    const cached = cachedModelsByDriver.get(driver.id);
    const cacheTtlMs = cached && cached.fallback ? 300000 : 600000;
    if (!force && cached && now - cached.fetchedAtMs < cacheTtlMs) {
      return {
        ok: true,
        harness: driver.id,
        defaultModel: defModel,
        models: cached.models,
        ...(cached.fallback ? { fallback: true } : {}),
      };
    }
    const resolved = resolveAgyBinary(driver);
    if (!resolved || typeof driver.listModels !== "function") {
      return {
        ok: true,
        harness: driver.id,
        defaultModel: defModel,
        models: driver.defaultModels || agyDriver.defaultModels,
        fallback: true,
      };
    }
    const res = await driver.listModels({ homeDir: resolvedHome, resolved });
    const models = Array.isArray(res && res.models) && res.models.length
      ? res.models
      : (driver.defaultModels || agyDriver.defaultModels);
    cachedModelsByDriver.set(driver.id, {
      models,
      fetchedAtMs: Date.now(),
      fallback: Boolean(res && res.fallback),
    });
    return {
      ok: true,
      harness: driver.id,
      defaultModel: (res && res.defaultModel) || defModel,
      models,
      ...(res && res.fallback ? { fallback: true } : {}),
    };
  }

  function getActiveRunForSession(sessionId) {
    if (!sessionId) return null;
    for (const r of runs.values()) {
      if (r && r.sessionId === sessionId && r.status === "running") {
        return r;
      }
    }
    return null;
  }

  const summaryCache = new WeakMap();

  function summarizeSession(s) {
    if (!s || typeof s !== "object") return null;
    const msgs = Array.isArray(s.messages) ? s.messages : [];
    const last = msgs.length ? msgs[msgs.length - 1] : null;
    const activeRun = getActiveRunForSession(s.id);
    const defaultId = getDefaultSessionId();
    const isDefault = Boolean(defaultId && s.id === defaultId);
    const minuteBucket = s.lastSeenAt ? "" : String(Math.floor(Date.now() / 60000));
    const cacheKey = [
      s.title || "",
      s.conversationId || "",
      s.workspace || "",
      s.model || "",
      s.mode || "",
      s.harness || "agy",
      s.source || "",
      s.updatedAt || "",
      s.threadId || "",
      s.lastSeenAt || "",
      s.lastCompletedAt || "",
      s.flagged ? "1" : "0",
      s.userHidden ? "1" : "0",
      s.hiddenAt || "",
      isDefault ? "1" : "0",
      msgs.length,
      last ? `${last.status || ""}:${last.text ? last.text.length : 0}:${last.tools ? last.tools.length : 0}:${last.error || ""}` : "",
      activeRun ? `${activeRun.runId}:${activeRun.status}:${activeRun.currentTool || ""}` : "",
      minuteBucket,
    ].join("|");
    const cached = summaryCache.get(s);
    if (cached && cached.key === cacheKey) {
      return cached.value;
    }

    const rawPreview = last
      ? String(last.text || (Array.isArray(last.images) && last.images.length ? `[${last.images.length} Image${last.images.length > 1 ? "s" : ""}]` : "") || last.error || "")
      : "";
    const attention = classifySessionAttention(s, activeRun);
    const value = {
      id: s.id,
      title: s.title,
      conversationId: s.conversationId || null,
      workspace: s.workspace,
      workspaceName: s.workspaceName || path.basename(s.workspace || ""),
      model: s.model,
      mode: s.mode,
      harness: s.harness || "agy",
      source: s.source || "pocket-cloud",
      isBackground: isBackgroundSession(s),
      userHidden: Boolean(s.userHidden),
      hiddenAt: s.hiddenAt || null,
      threadId: s.threadId || null,
      messageCount: msgs.length,
      lastMessagePreview: rawPreview.length > 140 ? rawPreview.slice(0, 137) + "..." : rawPreview,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      isDefault,
      ...attention,
    };
    summaryCache.set(s, { key: cacheKey, value });
    return value;
  }

  function listSessions({ includeHidden = false, query = "" } = {}) {
    const q = String(query || "").trim();
    const base = sessions.filter((s) => s && !s.ephemeral && (includeHidden || !s.userHidden));
    if (!q) return base.map(summarizeSession);
    const hits = [];
    for (const s of base) {
      const m = matchSessionQuery(s, q);
      if (m) hits.push({ s, ...m });
    }
    hits.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return String(b.s.updatedAt || "").localeCompare(String(a.s.updatedAt || ""));
    });
    return hits.map(({ s, matchSource, matchSnippet }) => ({
      ...summarizeSession(s),
      matchSource,
      ...(matchSnippet ? { matchSnippet } : {}),
    }));
  }

  function getHiddenSessionsCount() {
    return sessions.filter((s) => s && !s.ephemeral && s.userHidden).length;
  }

  function getSession(id) {
    const found = sessions.find((s) => s.id === id) || null;
    if (!found) return null;
    const defaultId = getDefaultSessionId();
    return {
      ...found,
      isDefault: Boolean(defaultId && found.id === defaultId),
      ...classifySessionAttention(found, getActiveRunForSession(found.id)),
    };
  }

  function ackSession(id, { flagged, unread } = {}) {
    const session = sessions.find((s) => s.id === id) || null;
    if (!session) return { ok: false, notFound: true };
    if (typeof flagged === "boolean") {
      session.flagged = flagged;
    }
    if (unread === true) {
      session.lastSeenAt = "1970-01-01T00:00:00.000Z";
      session.flagged = true;
    } else if (typeof flagged !== "boolean" || flagged === false) {
      session.lastSeenAt = new Date().toISOString();
      if (flagged === undefined) session.flagged = false;
    }
    saveSessions();
    return { ok: true, session: summarizeSession(session) };
  }

  function ackAllSessions() {
    const nowIso = new Date().toISOString();
    let count = 0;
    for (const s of sessions) {
      if (!s) continue;
      const activeRun = getActiveRunForSession(s.id);
      if (activeRun) continue;
      const att = classifySessionAttention(s, null);
      if (att.needsAttention) count += 1;
      s.lastSeenAt = nowIso;
      s.flagged = false;
    }
    saveSessions();
    return { ok: true, count };
  }

  function createSession({ title, workspace, model, mode = "auto", harness: requestedHarness = null, source = "pocket-cloud", threadId = null, ephemeral = false, hidden = false, isBackground = false } = {}) {
    const wsPath = resolveWorkspace(workspace);
    const driver = requestedHarness
      ? registry.resolveDriver(requestedHarness, { homeDir: resolvedHome })
      : getActiveDriver();
    const defModel = getAgyDefaultModel(driver);
    const now = new Date().toISOString();
    const bgFlag = Boolean(hidden || isBackground) || isBackgroundSessionSource(source);
    const session = {
      id: `agy-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      title: String(title || "New AGY Chat").trim().slice(0, 120) || "New AGY Chat",
      conversationId: null,
      harness: driver.id,
      workspace: wsPath,
      workspaceName: path.basename(wsPath),
      model: String(model || defModel).trim() || defModel,
      mode: ["auto", "plan", "safe"].includes(mode) ? mode : "auto",
      source: source || "pocket-cloud",
      ...(bgFlag ? { isBackground: true } : {}),
      ...(hidden ? { hidden: true } : {}),
      threadId: threadId ? String(threadId).trim() : null,
      ephemeral: Boolean(ephemeral),
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    sessions.unshift(session);
    if (!session.ephemeral) saveSessions();
    return session;
  }

  function deleteSession(id, { hard = false } = {}) {
    const session = sessions.find((s) => s && s.id === id) || null;
    if (!session) return false;
    if (recoverTimers.has(id)) {
      clearTimeout(recoverTimers.get(id));
      recoverTimers.delete(id);
    }
    if (hard === true || session.ephemeral === true) {
      sessions = sessions.filter((s) => s && s.id !== id);
      if (prefs.defaultWorkSessionId === id) {
        prefs.defaultWorkSessionId = null;
        savePrefs();
      }
      cleanupUploadsForKey(id);
      saveSessions();
      return true;
    }
    const nowIso = new Date().toISOString();
    session.userHidden = true;
    session.hiddenAt = nowIso;
    session.flagged = false;
    session.lastSeenAt = nowIso;
    if (prefs.defaultWorkSessionId === id) {
      prefs.defaultWorkSessionId = null;
      savePrefs();
    }
    saveSessions();
    return true;
  }

  function restoreSession(id) {
    const session = sessions.find((s) => s && s.id === id) || null;
    if (!session) return { ok: false, notFound: true };
    delete session.userHidden;
    delete session.hiddenAt;
    saveSessions();
    return { ok: true, session: summarizeSession(session) };
  }

  function syncActiveRunsFile() {
    const active = {};
    for (const r of runs.values()) {
      if (r && r.status === "running" && r.pid) {
        active[r.runId] = {
          runId: r.runId,
          sessionId: r.sessionId,
          conversationId: r.conversationId || null,
          pid: r.pid,
          pgid: r.pgid || r.pid,
          startedAt: r.startedAt,
        };
      }
    }
    try {
      writeJsonAtomic(activeRunsFile, active);
    } catch {}
  }

  function listHeadlessAgyProcesses() {
    if (typeof listProcessesImpl === "function") {
      try {
        const list = listProcessesImpl();
        return Array.isArray(list) ? list : [];
      } catch {
        return [];
      }
    }
    if (process.platform === "win32") return [];
    try {
      const out = execFileSync("ps", ["-eo", "pid=,pgid=,args="], { encoding: "utf8", timeout: 3000 });
      const results = [];
      for (const rawLine of String(out || "").split(/\r?\n/)) {
        const m = rawLine.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (!m) continue;
        results.push({
          pid: Number(m[1]),
          pgid: Number(m[2]),
          args: m[3],
        });
      }
      return results;
    } catch {
      return [];
    }
  }

  function reapOrphanRuns({ conversationId = null } = {}) {
    if (!enableOrphanReap || (process.platform === "win32" && typeof listProcessesImpl !== "function")) {
      return { reaped: [] };
    }
    const livePids = new Set([process.pid]);
    for (const r of runs.values()) {
      if (r && r.status === "running" && r.pid) livePids.add(Number(r.pid));
    }
    const saved = readJsonSafe(activeRunsFile, {});
    const savedPids = new Set();
    if (saved && typeof saved === "object") {
      for (const entry of Object.values(saved)) {
        if (entry && Number.isFinite(Number(entry.pid))) {
          savedPids.add(Number(entry.pid));
        }
      }
    }

    const targetConv = conversationId ? String(conversationId).trim() : "";
    const procs = listHeadlessAgyProcesses();
    const reaped = [];

    for (const p of procs) {
      if (!p || !Number.isFinite(Number(p.pid))) continue;
      const pid = Number(p.pid);
      const pgid = Number.isFinite(Number(p.pgid)) ? Number(p.pgid) : pid;
      const args = String(p.args || "");
      if (livePids.has(pid)) continue;
      // Only touch headless worker runs across registered harnesses, never interactive terminal sessions
      let isHeadlessWorker = false;
      let matchesConv = false;
      for (const drv of registry.listDrivers()) {
        if (typeof drv.matchOrphanProcess !== "function") continue;
        const m = drv.matchOrphanProcess(args, { conversationId: targetConv });
        if (m && m.isHeadlessWorker) {
          isHeadlessWorker = true;
          if (m.matchesConversation) matchesConv = true;
        }
      }
      if (!isHeadlessWorker) continue;

      const matchesSaved = savedPids.has(pid);
      if (!matchesSaved && !matchesConv) continue;

      try {
        if (typeof killPidImpl === "function") {
          killPidImpl({ pid, pgid, signal: "SIGTERM", args });
        } else {
          try {
            process.kill(-pgid, "SIGTERM");
          } catch {
            process.kill(pid, "SIGTERM");
          }
          const escTimer = setTimeout(() => {
            try {
              process.kill(-pgid, "SIGKILL");
            } catch {
              try {
                process.kill(pid, "SIGKILL");
              } catch {}
            }
          }, 500);
          if (escTimer.unref) escTimer.unref();
        }
        reaped.push({ pid, pgid, matchesSaved, matchesConv });
        log(`[agy-core] Reaped orphaned agy process pid=${pid} pgid=${pgid}${targetConv ? ` conv=${targetConv}` : ""}`);
      } catch {}
    }

    const cleaned = {};
    if (saved && typeof saved === "object") {
      const aliveSet = new Set(procs.map((p) => Number(p.pid)));
      const reapedSet = new Set(reaped.map((r) => r.pid));
      for (const [k, v] of Object.entries(saved)) {
        const entryPid = v && Number(v.pid);
        if (entryPid && !reapedSet.has(entryPid) && (livePids.has(entryPid) || aliveSet.has(entryPid))) {
          cleaned[k] = v;
        }
      }
    }
    for (const r of runs.values()) {
      if (r && r.status === "running" && r.pid) {
        cleaned[r.runId] = {
          runId: r.runId,
          sessionId: r.sessionId,
          conversationId: r.conversationId || null,
          pid: r.pid,
          pgid: r.pgid || r.pid,
          startedAt: r.startedAt,
        };
      }
    }
    try {
      writeJsonAtomic(activeRunsFile, cleaned);
    } catch {}
    return { reaped };
  }

  function pruneOldRuns() {
    if (runs.size <= MAX_RUNS) return;
    const keys = Array.from(runs.keys());
    for (const k of keys) {
      if (runs.size <= MAX_RUNS) break;
      const r = runs.get(k);
      if (r && r.status !== "running") runs.delete(k);
    }
  }

  function emitRunEvent(run, eventObj) {
    if (
      (eventObj.type === "delta" || eventObj.type === "thinking") &&
      typeof eventObj.text === "string" &&
      run.events.length > 0 &&
      run.events[run.events.length - 1].type === eventObj.type
    ) {
      run.events[run.events.length - 1].text += eventObj.text;
    } else {
      run.events.push(eventObj);
    }
    for (const listener of run.listeners) {
      try {
        listener.write(eventObj);
      } catch {}
    }
    for (const fn of runEventListeners) {
      try {
        fn(run, eventObj);
      } catch {}
    }
  }

  function closeRunListeners(run) {
    for (const listener of Array.from(run.listeners)) {
      try {
        listener.end();
      } catch {}
    }
    run.listeners.clear();
  }

  function killChildTree(child) {
    if (!child) return;
    try {
      if (process.platform !== "win32" && child.pid) {
        process.kill(-child.pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }

  function killRunProcess(run) {
    if (!run) return;
    clearRunTimers(run);
    if (run.child) killChildTree(run.child);
  }

  function clearRunTimers(run) {
    if (!run || !Array.isArray(run.timers)) return;
    for (const t of run.timers) {
      try {
        clearTimeout(t);
        clearInterval(t);
      } catch {}
    }
    run.timers.length = 0;
  }

  function runOneShotPrompt({
    prompt,
    workspace = null,
    model = null,
    mode = "safe",
    harness: requestedHarness = null,
    disableSlashCommands = false,
    forceModel = false,
    timeoutMs = 120000,
  } = {}) {
    const driver = requestedHarness
      ? registry.resolveDriver(requestedHarness, { homeDir: resolvedHome })
      : getActiveDriver();
    const defModel = getAgyDefaultModel(driver);
    const resolved = resolveAgyBinary(driver);
    if (!resolved) {
      return Promise.resolve({
        ok: false,
        text: "",
        durationSec: 0,
        model: model || defModel,
        harness: driver.id,
        usage: null,
        error: `'${driver.id}' CLI binary not found on node '${nodeId}'`,
      });
    }
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      return Promise.resolve({ ok: false, text: "", durationSec: 0, model: model || defModel, harness: driver.id, usage: null, error: "Missing prompt" });
    }

    const quotaRes = resolveModelForQuota({
      requestedModel: model || defModel,
      taskTier: "fast",
      forceModel: Boolean(forceModel),
      driver,
    });
    const effectiveModel = quotaRes.model;
    if (quotaRes.downshifted) {
      log(`[agy-core] Economy Mode routed one-shot ${quotaRes.originalModel} -> ${effectiveModel} (${quotaRes.reason})`);
    }
    const effectiveMode = ["auto", "plan", "safe"].includes(mode) ? mode : "safe";
    const wsPath = workspace ? resolveWorkspace(workspace) : resolvedHome;

    const args = typeof driver.buildOneShotArgs === "function"
      ? driver.buildOneShotArgs({
          prompt: cleanPrompt,
          model: effectiveModel,
          mode: effectiveMode,
          disableSlashCommands,
        })
      : driver.buildChatArgs({
          prompt: cleanPrompt,
          model: effectiveModel,
          mode: effectiveMode,
          disableSlashCommands,
        });

    return new Promise((resolve) => {
      const startMs = Date.now();
      let timedOut = false;
      let settled = false;
      let lineBuf = "";
      let stderrBuf = "";
      let text = "";
      let durationSec = null;
      let usage = null;
      let errText = null;
      const parser = driver.createStreamParser();

      const child = spawn(resolved.bin, args, {
        cwd: wsPath,
        env: buildChildEnv(driver),
        shell: resolved.useShell,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : 0;
      const timer = effectiveTimeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChildTree(child);
          }, effectiveTimeoutMs)
        : null;
      if (timer && timer.unref) timer.unref();

      const parseLine = (rawLine) => {
        const events = parser.parseLine(rawLine);
        for (const ev of events) {
          if (ev.type === "delta" && ev.text) {
            text += ev.text;
          } else if (ev.type === "result") {
            if (typeof ev.response === "string" && ev.response && (!text || ev.response.length >= text.length)) {
              text = ev.response;
            }
            if (typeof ev.durationSec === "number") durationSec = ev.durationSec;
            if (ev.usage) usage = ev.usage;
            if ((ev.isError || ev.error) && !errText) errText = ev.error || `${driver.id} error`;
          }
        }
      };

      const finish = (code) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (lineBuf.trim()) parseLine(lineBuf);
        if (durationSec == null) durationSec = Number(((Date.now() - startMs) / 1000).toFixed(2));
        if (timedOut) {
          return resolve({ ok: false, text, durationSec, model: effectiveModel, harness: driver.id, usage, error: `Timed out after ${Math.round(effectiveTimeoutMs / 1000)}s` });
        }
        if (code !== 0) {
          return resolve({ ok: false, text, durationSec, model: effectiveModel, harness: driver.id, usage, error: stderrBuf.trim() || errText || `${driver.id} exited with code ${code}` });
        }
        invalidateUsageCache();
        return resolve({ ok: Boolean(text.trim()), text: text.trim(), durationSec, model: effectiveModel, harness: driver.id, usage, error: text.trim() ? null : `Empty response from ${driver.id}` });
      };

      child.stdout.on("data", (chunk) => {
        lineBuf += chunk.toString("utf8");
        let nl;
        while ((nl = lineBuf.indexOf("\n")) >= 0) {
          const line = lineBuf.slice(0, nl);
          lineBuf = lineBuf.slice(nl + 1);
          parseLine(line);
        }
      });
      child.stderr.on("data", (chunk) => {
        if (stderrBuf.length < 16384) stderrBuf += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        errText = err && err.message ? err.message : String(err);
        finish(1);
      });
      child.on("close", (code) => finish(typeof code === "number" ? code : 1));
    });
  }

  function launchChatRun({
    sessionId = null,
    useDefaultSession = false,
    prompt,
    compiledPrompt = false,
    images = null,
    workspace = null,
    model = null,
    forceModel = false,
    mode = "auto",
    harness: requestedHarness = null,
    source = "pocket-cloud",
    via = null,
    threadId = null,
    ephemeral = false,
    suppressPush = false,
    title = null,
    hidden = false,
    browser = false,
    slashCommand = null,
    timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  } = {}) {
    let cleanPrompt = String(prompt || "").trim();
    const normSlash = slashCommand ? String(slashCommand).trim().replace(/^\/+/, "").toLowerCase() : "";
    if (browser === true || normSlash === "browser") {
      if (!/^\/browser(?:\s|$)/i.test(cleanPrompt)) {
        cleanPrompt = cleanPrompt ? `/browser ${cleanPrompt}` : "/browser";
      }
    } else if (normSlash && /^[a-z][a-z0-9_-]*$/i.test(normSlash) && !/^\/[a-z]/i.test(cleanPrompt)) {
      cleanPrompt = cleanPrompt ? `/${normSlash} ${cleanPrompt}` : `/${normSlash}`;
    }
    const hasImages = Array.isArray(images) && images.length > 0;
    if (!cleanPrompt && !hasImages) {
      throw new Error("Missing prompt or image attachments");
    }

    const effectiveMode = ["auto", "plan", "safe"].includes(mode) ? mode : "auto";
    let targetSessionId = sessionId;
    if (!targetSessionId && useDefaultSession) {
      targetSessionId = getDefaultSessionId();
    }
    let session = targetSessionId ? sessions.find((s) => s.id === targetSessionId) || null : null;
    const driver = getDriverForSession(session, requestedHarness);
    const defModel = getAgyDefaultModel(driver);
    const resolved = resolveAgyBinary(driver);
    if (!resolved) {
      throw new Error(`'${driver.id}' CLI binary not found on node '${nodeId}'`);
    }

    const taskTier = isBackgroundSessionSource(source) || ephemeral ? "fast" : "chat";
    const quotaChoice = resolveModelForQuota({
      requestedModel: model || (session && session.model) || defModel,
      taskTier,
      forceModel: Boolean(forceModel),
      driver,
    });
    const resolvedChatModel = quotaChoice.model;
    if (quotaChoice.downshifted) {
      log(`[agy-core] Economy Mode routed ${source || "chat"} ${quotaChoice.originalModel} -> ${resolvedChatModel} (${quotaChoice.reason})`);
    }

    if (!session) {
      if (useDefaultSession) {
        const wsList = listWorkspaces();
        const preferredWs =
          workspace ||
          (wsList.find(
            (w) =>
              w.name === "pocket-cloud" ||
              w.name === "pocket-cloud-public" ||
              (w.path && fs.existsSync(path.join(w.path, "scripts", "clusterctl")))
          ) || {}).name ||
          null;
        session = createSession({
          title: via === "even-ai" || source === "even-ai" ? "Even AI · Work Session" : "Whisper Flow · Work Session",
          workspace: preferredWs,
          model: resolvedChatModel,
          mode: effectiveMode,
          harness: driver.id,
          source,
          threadId,
        });
        prefs.defaultWorkSessionId = session.id;
        savePrefs();
      } else {
        const autoTitle = String(title || "").trim().slice(0, 120) || deriveCleanSessionTitle(cleanPrompt, source, hasImages);
        session = createSession({
          title: autoTitle,
          workspace,
          model: resolvedChatModel,
          mode: effectiveMode,
          harness: driver.id,
          source,
          threadId,
          ephemeral: Boolean(ephemeral),
          hidden: Boolean(hidden),
        });
      }
    } else {
      if (!session.harness) session.harness = driver.id;
      if (session.userHidden) {
        delete session.userHidden;
        delete session.hiddenAt;
      }
      const curWs = session.workspace ? path.resolve(session.workspace) : "";
      if (!curWs || !fs.existsSync(curWs) || isDeployedAppsDir(curWs)) {
        try {
          session.workspace = resolveWorkspace(session.workspace || session.workspaceName);
        } catch {
          session.workspace = resolveWorkspace(null);
        }
        session.workspaceName = path.basename(session.workspace);
      }
      if (workspace) {
        const trimmedWs = String(workspace).trim();
        const sameAsExisting =
          trimmedWs === session.workspace ||
          trimmedWs === session.workspaceName ||
          trimmedWs === path.basename(session.workspace || "");
        if (!sameAsExisting) {
          session.workspace = resolveWorkspace(trimmedWs);
          session.workspaceName = path.basename(session.workspace);
        } else if (isDeployedAppsDir(path.resolve(session.workspace))) {
          session.workspace = resolveWorkspace(session.workspace);
          session.workspaceName = path.basename(session.workspace);
        }
      }
      if (model || quotaChoice.downshifted) session.model = resolvedChatModel;
      if (mode) session.mode = effectiveMode;
      if (threadId && !session.threadId) session.threadId = String(threadId).trim();
    }

    const savedImages = hasImages ? saveUploadedImages(session.id, images) : [];
    if (!cleanPrompt && !savedImages.length) {
      throw new Error("Missing prompt or valid image attachments");
    }
    const nowIso = new Date().toISOString();
    let effectivePrompt = cleanPrompt;
    let injected = false;
    let waymarkHintInjected = false;
    if (compiledPrompt) {
      if (savedImages.length) {
        const hint = typeof driver.formatImagesPromptHint === "function"
          ? driver.formatImagesPromptHint(savedImages, { style: "compiled" })
          : agyDriver.formatImagesPromptHint(savedImages, { style: "compiled" });
        effectivePrompt = cleanPrompt ? `${cleanPrompt}\n\n${hint}` : hint;
      }
    } else {
      const built = buildEffectivePrompt({
        cleanPrompt,
        session,
        getClusterContext,
        images: savedImages,
        driver,
      });
      effectivePrompt = built.effectivePrompt;
      injected = built.injected;
      waymarkHintInjected = built.waymarkHintInjected;
    }
    if (injected) {
      session.clusterContextInjectedAt = nowIso;
    }
    if (waymarkHintInjected) {
      session.waymarkE2eHintInjectedAt = nowIso;
    }

    const userMsg = {
      id: `msg-${crypto.randomBytes(4).toString("hex")}`,
      role: "user",
      text: cleanPrompt || (savedImages.length === 1 ? "Attached image" : `Attached ${savedImages.length} images`),
      images: savedImages,
      via: via || null,
      createdAt: nowIso,
    };
    const assistantMsg = {
      id: `msg-${crypto.randomBytes(4).toString("hex")}`,
      role: "assistant",
      text: "",
      thinking: "",
      tools: [],
      status: "streaming",
      model: session.model,
      mode: session.mode,
      harness: driver.id,
      durationSec: null,
      usage: null,
      error: null,
      createdAt: nowIso,
    };
    session.messages.push(userMsg, assistantMsg);
    session.lastSeenAt = nowIso;
    session.flagged = false;
    session.updatedAt = nowIso;
    if (!session.ephemeral) saveSessions();

    const addDirs = [];
    const sessionHasImages =
      savedImages.length > 0 ||
      (Array.isArray(session.messages) && session.messages.some((m) => Array.isArray(m.images) && m.images.length > 0));
    if (sessionHasImages) {
      const safeSessionId = String(session.id).replace(/[^a-zA-Z0-9_-]/g, "");
      if (safeSessionId) {
        const sessUploadsDir = path.join(uploadsDir, safeSessionId);
        if (fs.existsSync(sessUploadsDir)) {
          addDirs.push(sessUploadsDir);
        }
      }
    }
    if (recoverTimers.has(session.id)) {
      clearTimeout(recoverTimers.get(session.id));
      recoverTimers.delete(session.id);
    }
    for (const existingRun of runs.values()) {
      if (
        existingRun &&
        existingRun.status === "running" &&
        (existingRun.sessionId === session.id || (session.conversationId && existingRun.conversationId === session.conversationId))
      ) {
        existingRun.superseded = true;
        existingRun.cancelled = true;
        killRunProcess(existingRun);
      }
    }
    if (session.conversationId) {
      reapOrphanRuns({ conversationId: session.conversationId });
    }

    const args = driver.buildChatArgs({
      prompt: effectivePrompt,
      model: session.model,
      mode: session.mode,
      conversationId: session.conversationId || null,
      addDirs,
      images: savedImages,
    });

    const isRecoveryTurn = source === "auto-resume" || source === "auto-recover";
    const shouldSuppressPush =
      Boolean(suppressPush) ||
      Boolean(hidden) ||
      (isRecoveryTurn ? isBackgroundSession(session) : isBackgroundSessionSource(source));
    const runId = `run-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const run = {
      runId,
      sessionId: session.id,
      conversationId: session.conversationId || null,
      harness: driver.id,
      threadId: session.threadId || null,
      status: "running",
      cancelled: false,
      superseded: false,
      timedOut: false,
      stalled: false,
      stallReason: null,
      resultReceived: false,
      hasActiveTool: false,
      lastActivityMs: Date.now(),
      pid: null,
      pgid: null,
      suppressPush: shouldSuppressPush,
      currentTool: null,
      events: [],
      listeners: new Set(),
      timers: [],
      child: null,
      startedAt: nowIso,
      finishedAt: null,
    };
    pruneOldRuns();
    runs.set(runId, run);

    let lineBuf = "";
    let stderrBuf = "";
    let lastSaveMs = Date.now();
    const toolMap = new Map();
    const parser = driver.createStreamParser();

    const child = spawn(resolved.bin, args, {
      cwd: session.workspace,
      env: buildChildEnv(driver),
      shell: resolved.useShell,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    run.child = child;
    run.pid = child.pid || null;
    run.pgid = child.pid || null;
    syncActiveRunsFile();

    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : 0;
    const timer = effectiveTimeoutMs > 0
      ? setTimeout(() => {
          run.timedOut = true;
          killRunProcess(run);
        }, effectiveTimeoutMs)
      : null;
    if (timer) {
      if (timer.unref) timer.unref();
      run.timers.push(timer);
    }

    let resultGraceTimer = null;
    let stallTimer = null;
    let finalized = false;

    const maybeSaveStreamingSession = () => {
      if (session.ephemeral || isShuttingDown) return;
      const now = Date.now();
      if (now - lastSaveMs >= 10000) {
        lastSaveMs = now;
        session.updatedAt = new Date(now).toISOString();
        saveSessions();
      }
    };

    function handleStdoutLine(rawLine) {
      const events = parser.parseLine(rawLine);
      for (const ev of events) {
        if (ev.type === "notice") {
          emitRunEvent(run, { type: "notice", text: ev.text });
          continue;
        }
        if (ev.type === "init") {
          if (ev.conversationId && ev.conversationId !== session.conversationId) {
            session.conversationId = ev.conversationId;
            run.conversationId = ev.conversationId;
            if (!session.ephemeral && !isShuttingDown) saveSessions();
            syncActiveRunsFile();
          }
          emitRunEvent(run, {
            type: "init",
            runId,
            sessionId: session.id,
            conversationId: session.conversationId,
            harness: driver.id,
            model: ev.model || session.model,
            cwd: ev.cwd || session.workspace,
          });
          continue;
        }
        if (ev.type === "meta") {
          if (ev.conversationId && !session.conversationId) {
            session.conversationId = ev.conversationId;
            run.conversationId = ev.conversationId;
            if (!session.ephemeral && !isShuttingDown) saveSessions();
            syncActiveRunsFile();
          }
          continue;
        }
        if (ev.type === "delta" && ev.text) {
          run.hasActiveTool = false;
          assistantMsg.text += ev.text;
          emitRunEvent(run, { type: "delta", text: ev.text });
          maybeSaveStreamingSession();
          continue;
        }
        if (ev.type === "thinking" && ev.text) {
          assistantMsg.thinking += ev.text;
          emitRunEvent(run, { type: "thinking", text: ev.text });
          continue;
        }
        if (ev.type === "tool" && ev.name) {
          const stepKey = ev.stepIndex != null ? String(ev.stepIndex) : `${ev.name}-${toolMap.size}`;
          const prev = toolMap.get(stepKey) || {};
          const entry = {
            stepIndex: ev.stepIndex ?? null,
            name: ev.name,
            state: ev.state || prev.state || "ACTIVE",
            params: ev.params || prev.params || "",
            error: ev.error || prev.error || null,
          };
          if (!toolMap.has(stepKey)) {
            assistantMsg.tools.push(entry);
          } else {
            Object.assign(prev, entry);
          }
          toolMap.set(stepKey, assistantMsg.tools[assistantMsg.tools.length - 1] || entry);
          run.currentTool = entry.name;
          run.hasActiveTool = entry.state === "ACTIVE" || entry.state === "RUNNING";
          emitRunEvent(run, { type: "tool", tool: entry });
          maybeSaveStreamingSession();
          continue;
        }
        if (ev.type === "progress") {
          const prog = {
            completedSteps: Math.max(0, Number(ev.completedSteps) || 0),
            totalSteps: Math.max(0, Number(ev.totalSteps) || 0),
            currentStep: typeof ev.currentStep === "string" ? ev.currentStep.trim().slice(0, 240) : "",
            steps: Array.isArray(ev.steps) ? ev.steps.slice(0, 20) : [],
            updatedAt: new Date().toISOString(),
          };
          assistantMsg.progress = prog;
          run.progress = prog;
          emitRunEvent(run, { type: "progress", ...prog });
          maybeSaveStreamingSession();
          continue;
        }
        if (ev.type === "result") {
          if (ev.conversationId) {
            session.conversationId = ev.conversationId;
            run.conversationId = ev.conversationId;
          }
          if (typeof ev.response === "string" && ev.response && (!assistantMsg.text || ev.response.length > assistantMsg.text.length)) {
            assistantMsg.text = ev.response;
          }
          if (typeof ev.durationSec === "number") assistantMsg.durationSec = ev.durationSec;
          if (ev.usage) assistantMsg.usage = ev.usage;
          if (ev.deniedError && !assistantMsg.error) {
            assistantMsg.error = ev.deniedError;
          } else if ((ev.isError || ev.error) && !assistantMsg.error) {
            assistantMsg.error = ev.error || `${driver.id} error`;
          }
          run.resultReceived = true;
          run.hasActiveTool = false;
          const graceMs = Number.isFinite(Number(resultExitGraceMs)) ? Math.max(0, Number(resultExitGraceMs)) : 0;
          if (graceMs > 0 && !resultGraceTimer) {
            resultGraceTimer = setTimeout(() => {
              if (!finalized && !isShuttingDown) {
                log(`[agy-core] Post-result exit grace (${graceMs}ms) expired for run ${runId}; reaping child`);
                killRunProcess(run);
                finalize(0);
              }
            }, graceMs);
            if (resultGraceTimer.unref) resultGraceTimer.unref();
            run.timers.push(resultGraceTimer);
          }
        }
      }
    }

    child.stdout.on("data", (chunk) => {
      run.lastActivityMs = Date.now();
      lineBuf += chunk.toString("utf8");
      let nl;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        handleStdoutLine(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      run.lastActivityMs = Date.now();
      if (stderrBuf.length < 16384) stderrBuf += chunk.toString("utf8");
    });

    const effectiveStallMs = Number.isFinite(Number(stallTimeoutMs)) ? Math.max(0, Number(stallTimeoutMs)) : 0;
    const effectiveToolStallMs = Number.isFinite(Number(toolStallTimeoutMs))
      ? Math.max(effectiveStallMs, Number(toolStallTimeoutMs))
      : effectiveStallMs;
    const effectiveStallCheckMs = Number.isFinite(Number(stallCheckIntervalMs)) ? Math.max(0, Number(stallCheckIntervalMs)) : 0;

    let finalize = null;
    if (effectiveStallMs > 0 && effectiveStallCheckMs > 0) {
      stallTimer = setInterval(() => {
        if (finalized || isShuttingDown) return;
        const thresholdMs = run.hasActiveTool ? effectiveToolStallMs : effectiveStallMs;
        const idleMs = Date.now() - run.lastActivityMs;
        if (idleMs <= thresholdMs) return;

        if (session.conversationId && typeof driver.recoverTranscript === "function") {
          const tr = driver.recoverTranscript({
            homeDir: resolvedHome,
            appDataDir,
            conversationId: session.conversationId,
            sinceIso: run.startedAt,
          });
          if (tr.recovered) {
            assistantMsg.text = tr.text;
            assistantMsg.recoveredFromTranscript = true;
            assistantMsg.error = null;
            run.resultReceived = true;
            log(`[agy-core] Recovered completed reply from transcript for stalled run ${runId}`);
            killRunProcess(run);
            if (finalize) finalize(0);
            return;
          }
          if (tr.lastActivityMs > run.lastActivityMs) {
            run.lastActivityMs = tr.lastActivityMs;
            return;
          }
        }
        run.stalled = true;
        run.stallReason = `Turn stalled with no output for ${Math.round(idleMs / 1000)}s`;
        log(`[agy-core] ${run.stallReason} (run=${runId}, session=${session.id})`);
        killRunProcess(run);
        if (finalize) finalize(1);
      }, effectiveStallCheckMs);
      if (stallTimer.unref) stallTimer.unref();
      run.timers.push(stallTimer);
    }

    const waitPromise = new Promise((resolveDone) => {
      finalize = (code) => {
        if (finalized) return;
        finalized = true;
        clearRunTimers(run);
        if (timer) clearTimeout(timer);
        if (resultGraceTimer) clearTimeout(resultGraceTimer);
        if (stallTimer) clearInterval(stallTimer);

        if (isShuttingDown) {
          run.status = "interrupted";
          syncActiveRunsFile();
          closeRunListeners(run);
          resolveDone({
            type: "shutdown",
            runId,
            sessionId: session.id,
            conversationId: session.conversationId,
          });
          return;
        }

        if (lineBuf.trim()) handleStdoutLine(lineBuf);

        if (!run.cancelled && !run.resultReceived && (run.stalled || code !== 0) && session.conversationId && typeof driver.recoverTranscript === "function") {
          const tr = driver.recoverTranscript({
            homeDir: resolvedHome,
            appDataDir,
            conversationId: session.conversationId,
            sinceIso: run.startedAt,
          });
          if (tr.recovered) {
            assistantMsg.text = tr.text;
            assistantMsg.recoveredFromTranscript = true;
            assistantMsg.error = null;
            run.resultReceived = true;
            run.stalled = false;
          }
        }

        let finalType = "done";
        if (run.cancelled) {
          run.status = "cancelled";
          assistantMsg.status = "cancelled";
          assistantMsg.error = run.superseded ? "Superseded by newer turn" : "Cancelled by user";
          finalType = "cancelled";
        } else if (run.resultReceived && assistantMsg.text && !assistantMsg.error) {
          run.status = "done";
          assistantMsg.status = "done";
          assistantMsg.error = null;
          invalidateUsageCache();
        } else if (run.stalled) {
          run.status = "error";
          assistantMsg.status = "error";
          assistantMsg.error = run.stallReason || "Turn stalled with no output";
          finalType = "error";
        } else if (run.timedOut) {
          run.status = "error";
          assistantMsg.status = "error";
          assistantMsg.error = `Timed out after ${Math.round(effectiveTimeoutMs / 1000)}s`;
          finalType = "error";
        } else if (code !== 0) {
          run.status = "error";
          assistantMsg.status = "error";
          assistantMsg.error = stderrBuf.trim() || assistantMsg.error || `${driver.id} exited with code ${code}`;
          finalType = "error";
        } else if (!assistantMsg.text && assistantMsg.error) {
          run.status = "error";
          assistantMsg.status = "error";
          finalType = "error";
        } else {
          run.status = "done";
          assistantMsg.status = "done";
          invalidateUsageCache();
        }

        const doneAt = new Date().toISOString();
        run.finishedAt = doneAt;
        syncActiveRunsFile();
        assistantMsg.finishedAt = doneAt;
        session.lastCompletedAt = doneAt;
        session.updatedAt = doneAt;
        if (!session.ephemeral) saveSessions();

        const payload = {
          type: finalType,
          runId,
          sessionId: session.id,
          conversationId: session.conversationId,
          message: assistantMsg,
          session: summarizeSession(session),
          error: assistantMsg.error || null,
        };
        emitRunEvent(run, payload);
        if (
          finalType === "error" &&
          !run.cancelled &&
          !session.ephemeral &&
          AUTO_RESUME_ENABLED &&
          (run.stalled || isRecoverableRunError(assistantMsg.error))
        ) {
          scheduleAutoRecover(session, assistantMsg.error);
        }
        const attKind = payload.session && payload.session.attentionKind;
        if (
          !session.ephemeral &&
          !run.suppressPush &&
          !isBackgroundSession(session) &&
          finalType !== "cancelled" &&
          matchesPushAttentionMode(prefs.push && prefs.push.mode, attKind)
        ) {
          const pushPayload = buildPushPayloadForSession(session, payload.session, prefs.push);
          if (shouldSendPushForAttention(prefs.push, attKind)) {
            sendNtfyNotification({
              serverUrl: prefs.push.serverUrl,
              topic: prefs.push.topic,
              token: prefs.push.token,
              ...pushPayload,
              fetchImpl: fetchImpl || global.fetch,
            })
              .then((res) => {
                if (res && !res.ok) {
                  log(`[agy-core] ntfy push failed: ${res.error || res.status}`);
                }
              })
              .catch((err) => {
                log(`[agy-core] ntfy push error: ${err && err.message ? err.message : String(err)}`);
              });
          }
          if (webPush.getStatus().subscriptionCount > 0) {
            webPush
              .sendToAll({
                title: pushPayload.title,
                body: pushPayload.message,
                url: pushPayload.targetUrl || "/#agy",
                tag: `agy-${session.id}`,
                app: "agy",
                urgency: pushPayload.priority >= 4 ? "high" : "normal",
                data: { sessionId: session.id, url: pushPayload.targetUrl || "/#agy", app: "agy" },
              })
              .catch((err) => {
                log(`[agy-core] web push error: ${err && err.message ? err.message : String(err)}`);
              });
          }
        }
        closeRunListeners(run);
        if (session.ephemeral) {
          sessions = sessions.filter((s) => s.id !== session.id);
          cleanupUploadsForKey(session.id);
        }
        resolveDone(payload);
      };

      child.on("error", (err) => {
        if (!stderrBuf) stderrBuf = err && err.message ? err.message : String(err);
        finalize(1);
      });
      child.on("close", (code) => finalize(typeof code === "number" ? code : 1));
    });

    return {
      runId,
      sessionId: session.id,
      hostNodeId: nodeId,
      images: savedImages,
      waitPromise,
    };
  }

  function startChatTurn(opts) {
    const { runId, sessionId, hostNodeId, images } = launchChatRun(opts);
    return { runId, sessionId, hostNodeId, images };
  }

  function attachSseStream(req, res, runId) {
    const run = runs.get(runId);
    if (!run) return false;

    if (res.socket && typeof res.socket.setTimeout === "function") {
      res.socket.setTimeout(0);
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const writeEvent = (ev) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${ev.type || "message"}\ndata: ${JSON.stringify(ev)}\n\n`);
    };

    for (const ev of run.events) {
      writeEvent(ev);
    }

    if (run.status !== "running") {
      res.end();
      return true;
    }

    let heartbeat = null;
    const listener = {
      write: writeEvent,
      end: () => {
        if (heartbeat) clearInterval(heartbeat);
        if (!res.writableEnded) res.end();
      },
    };
    run.listeners.add(listener);

    heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(heartbeat);
        return;
      }
      res.write(": keepalive\n\n");
    }, 15000);
    if (heartbeat.unref) heartbeat.unref();

    req.on("close", () => {
      if (heartbeat) clearInterval(heartbeat);
      run.listeners.delete(listener);
    });
    return true;
  }

  function cancelRun(runId) {
    const run = runs.get(runId);
    if (!run) return { ok: false, notFound: true };
    if (run.status !== "running") return { ok: true, status: run.status, alreadyFinished: true };
    run.cancelled = true;
    killRunProcess(run);
    return { ok: true, runId, status: "cancelling" };
  }

  function pumpQueue() {
    if (queuePumpActive) return;
    const next = queue.find((j) => j.status === "queued");
    if (!next) return;

    queuePumpActive = true;
    next.status = "running";
    next.startedAt = new Date().toISOString();
    saveQueue();

    let started;
    try {
      started = launchChatRun({
        title: next.title || null,
        prompt: next.prompt,
        images: next.images || null,
        workspace: next.workspace,
        model: next.model,
        forceModel: Boolean(next.forceModel),
        mode: next.mode,
        harness: next.harness || null,
        source: next.source || "headless-queue",
        suppressPush: Boolean(next.suppressPush) || Boolean(next.isBackground) || isBackgroundSessionSource(next.source),
        hidden: Boolean(next.isBackground) || Boolean(next.hidden),
      });
    } catch (err) {
      next.status = "error";
      next.error = err.message;
      next.finishedAt = new Date().toISOString();
      saveQueue();
      queuePumpActive = false;
      setImmediate(pumpQueue);
      return;
    }

    next.runId = started.runId;
    next.sessionId = started.sessionId;
    saveQueue();

    started.waitPromise
      .then(async (res) => {
        const msg = (res && res.message) || {};
        const finalStatus = res && res.type === "done" ? "done" : res && res.type === "cancelled" ? "cancelled" : "error";
        next.conversationId = (res && res.conversationId) || null;
        next.durationSec = msg.durationSec ?? null;
        next.error = msg.error || (res && res.error) || null;
        const fullText = String(msg.text || "").trim();
        next.resultPreview = fullText.length > 600 ? fullText.slice(0, 597) + "..." : fullText;

        next.status = finalStatus;
        next.finishedAt = new Date().toISOString();
        saveQueue();
      })
      .catch((err) => {
        next.status = "error";
        next.error = err && err.message ? err.message : String(err);
        next.finishedAt = new Date().toISOString();
        saveQueue();
      })
      .finally(() => {
        queuePumpActive = false;
        setImmediate(pumpQueue);
      });
  }

  function listQueue() {
    return queue
      .slice()
      .reverse()
      .map((j) => ({
        ...j,
        isBackground: Boolean(j.isBackground) || Boolean(j.hidden) || isBackgroundSessionSource(j.source),
      }));
  }

  function enqueueJob({
    title,
    prompt,
    images = null,
    workspace,
    model,
    mode = "plan",
    harness: requestedHarness = null,
    source = "pocket-cloud",
    forceModel = false,
    suppressPush = false,
    hidden = false,
  } = {}) {
    const driver = requestedHarness
      ? registry.resolveDriver(requestedHarness, { homeDir: resolvedHome })
      : getActiveDriver();
    const defModel = getAgyDefaultModel(driver);
    if (!isAvailable(driver)) {
      throw new Error(`'${driver.id}' CLI binary not found on node '${nodeId}'`);
    }
    const cleanPrompt = String(prompt || "").trim();
    const hasImages = Array.isArray(images) && images.length > 0;
    if (!cleanPrompt && !hasImages) throw new Error("Missing queue prompt or image");
    const jobId = `aq-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const savedImages = hasImages ? saveUploadedImages(jobId, images) : [];
    if (!cleanPrompt && !savedImages.length) {
      throw new Error("Missing queue prompt or valid image attachments");
    }
    const wsPath = resolveWorkspace(workspace);
    const isBackground = Boolean(hidden) || isBackgroundSessionSource(source);
    const job = {
      id: jobId,
      title: String(title || cleanPrompt.split(/\r?\n/)[0] || (savedImages.length ? "Image Task" : "AGY Task")).trim().slice(0, 120),
      prompt: cleanPrompt,
      images: savedImages.length ? savedImages : null,
      workspace: wsPath,
      workspaceName: path.basename(wsPath),
      harness: driver.id,
      model: String(model || defModel).trim() || defModel,
      forceModel: Boolean(forceModel),
      mode: ["auto", "plan", "safe"].includes(mode) ? mode : "plan",
      source: source || "pocket-cloud",
      isBackground,
      suppressPush: Boolean(suppressPush) || isBackground,
      ...(hidden ? { hidden: true } : {}),
      status: "queued",
      runId: null,
      sessionId: null,
      conversationId: null,
      durationSec: null,
      resultPreview: "",
      error: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    };
    queue.push(job);
    saveQueue();
    setImmediate(pumpQueue);
    return job;
  }

  function cancelJob(jobId) {
    const idx = queue.findIndex((j) => j.id === jobId);
    if (idx === -1) return { ok: false, notFound: true };
    const job = queue[idx];
    if (job.status === "running" && job.runId) {
      cancelRun(job.runId);
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
      saveQueue();
      return { ok: true, id: jobId, action: "cancelled" };
    }
    queue.splice(idx, 1);
    saveQueue();
    return { ok: true, id: jobId, action: "removed" };
  }

  function getUsage(force = false) {
    const driver = getActiveDriver();
    const resolved = resolveAgyBinary(driver);
    if (!resolved) {
      return Promise.resolve({
        ok: false,
        available: false,
        supported: Boolean(driver.capabilities && driver.capabilities.quotaUsage),
        harness: driver.id,
        hostNodeId: nodeId,
        cached: false,
        stale: false,
        fetchedAt: null,
        description: "",
        groups: [],
        summary: null,
        rawText: "",
        breakdown: getUsageBreakdown(force),
        error: `'${driver.id}' CLI binary not found on node '${nodeId}'`,
      });
    }

    if (!(driver.capabilities && driver.capabilities.quotaUsage) || typeof driver.fetchUsage !== "function") {
      return Promise.resolve({
        ok: true,
        available: true,
        supported: false,
        harness: driver.id,
        hostNodeId: nodeId,
        cached: false,
        stale: false,
        fetchedAt: null,
        description: `${driver.label} does not report quota usage.`,
        groups: [],
        summary: null,
        rawText: "",
        breakdown: getUsageBreakdown(force),
      });
    }

    const buildCacheResponse = (stale = false, error = null) => ({
      ok: true,
      available: true,
      supported: true,
      harness: driver.id,
      hostNodeId: nodeId,
      cached: true,
      stale,
      ...(error ? { error } : {}),
      fetchedAt: cachedUsage.fetchedAt,
      description: cachedUsage.description,
      groups: cachedUsage.groups,
      summary: cachedUsage.summary,
      rawText: cachedUsage.rawText,
      economy: getEconomyStatus(),
      breakdown: getUsageBreakdown(force),
    });

    const now = Date.now();
    if (cachedUsage && !usageInvalidated) {
      if (!force && now - cachedUsage.fetchedAtMs < USAGE_CACHE_TTL_MS) {
        return Promise.resolve(buildCacheResponse(false));
      }
      if (force && now - cachedUsage.fetchedAtMs < USAGE_FORCE_MIN_GAP_MS) {
        return Promise.resolve(buildCacheResponse(false));
      }
    }

    if (usageInFlight) return usageInFlight;

    usageInFlight = driver.fetchUsage({ homeDir: resolvedHome, resolved }).then((parsed) => {
      usageInFlight = null;
      if (parsed && parsed.ok) {
        const fetchedAtMs = Date.now();
        const fetchedAt = new Date(fetchedAtMs).toISOString();
        cachedUsage = {
          description: parsed.description || "",
          groups: parsed.groups || [],
          summary: parsed.summary || null,
          rawText: parsed.rawText || "",
          fetchedAt,
          fetchedAtMs,
        };
        usageInvalidated = false;
        try {
          writeJsonAtomic(usageFile, {
            description: cachedUsage.description,
            groups: cachedUsage.groups,
            summary: cachedUsage.summary,
            rawText: cachedUsage.rawText,
            fetchedAt,
          });
        } catch (writeErr) {
          log(`[agy-core] failed saving usage cache: ${writeErr.message}`);
        }
        return {
          ok: true,
          available: true,
          supported: true,
          harness: driver.id,
          hostNodeId: nodeId,
          cached: false,
          stale: false,
          fetchedAt,
          description: cachedUsage.description,
          groups: cachedUsage.groups,
          summary: cachedUsage.summary,
          rawText: cachedUsage.rawText,
          economy: getEconomyStatus(),
          breakdown: getUsageBreakdown(force),
        };
      }
      const errMsg = (parsed && parsed.error) || `Failed to fetch ${driver.id} usage`;
      if (cachedUsage) {
        return buildCacheResponse(true, errMsg);
      }
      return {
        ok: false,
        available: true,
        supported: true,
        harness: driver.id,
        hostNodeId: nodeId,
        cached: false,
        stale: false,
        fetchedAt: null,
        description: "",
        groups: [],
        summary: null,
        rawText: "",
        breakdown: getUsageBreakdown(force),
        error: errMsg,
      };
    });

    return usageInFlight;
  }

  function getInfo() {
    const driver = getActiveDriver();
    const resolved = resolveAgyBinary(driver);
    const pending = queue.filter(
      (j) =>
        (j.status === "queued" || j.status === "running") &&
        !j.isBackground &&
        !j.hidden &&
        !isBackgroundSessionSource(j.source)
    ).length;
    const backgroundQueuePendingCount = queue.filter(
      (j) =>
        (j.status === "queued" || j.status === "running") &&
        (j.isBackground || j.hidden || isBackgroundSessionSource(j.source))
    ).length;
    const summaries = sessions.filter((s) => s && !s.userHidden).map(summarizeSession);
    const activeRunsCount = summaries.filter((s) => s.runStatus === "running" && !s.isBackground).length;
    const backgroundRunsCount = summaries.filter((s) => s.runStatus === "running" && s.isBackground).length;
    const attentionRank = (kind) => {
      if (kind === "error" || kind === "permission") return 0;
      if (kind === "question" || kind === "plan") return 1;
      return 2;
    };
    const attentionAll = summaries
      .filter((s) => s.needsAttention)
      .sort((a, b) => {
        const ra = attentionRank(a.attentionKind);
        const rb = attentionRank(b.attentionKind);
        if (ra !== rb) return ra - rb;
        return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
      });
    const attentionSessions = attentionAll.slice(0, 6).map((s) => ({
      id: s.id,
      title: s.title,
      workspaceName: s.workspaceName,
      attentionKind: s.attentionKind,
      attentionLabel: s.attentionLabel,
      attentionSnippet: s.attentionSnippet,
      lastCompletedAt: s.lastCompletedAt,
      updatedAt: s.updatedAt,
    }));
    const defSession = getDefaultSession();
    const version = getAgyVersion(driver);
    return {
      binary: resolved ? resolved.bin : null,
      agyVersion: version,
      activeHarness: getActiveHarnessId(),
      harness: {
        id: driver.id,
        label: driver.label,
        version,
        binary: resolved ? resolved.bin : null,
        capabilities: { ...(driver.capabilities || {}) },
      },
      availableHarnesses: registry.detectHarnesses({ homeDir: resolvedHome, activeId: driver.id }),
      defaultModel: getAgyDefaultModel(driver),
      defaultSessionId: defSession ? defSession.id : null,
      defaultSessionTitle: defSession ? defSession.title : null,
      workspaceRoot: process.env.AGY_WORKSPACES_ROOT || path.join(resolvedHome, "Documents", "Code"),
      sessionsCount: summaries.length,
      hiddenSessionsCount: getHiddenSessionsCount(),
      activeRunsCount,
      backgroundRunsCount,
      attentionCount: attentionAll.length,
      attentionSessions,
      queuePendingCount: pending,
      backgroundQueuePendingCount,
      queueTotalCount: queue.length,
      runTimeoutMs: DEFAULT_RUN_TIMEOUT_MS,
      push: getPushConfig(),
      economy: getEconomyStatus(),
    };
  }

  function scheduleAutoRecover(session, errorReason = "") {
    if (!AUTO_RESUME_ENABLED || isShuttingDown || !session || session.ephemeral || !isAvailable()) return;
    if (recoverTimers.has(session.id)) return;
    const nowMs = Date.now();
    const prevAttempts = Array.isArray(session.autoResumeAttempts)
      ? session.autoResumeAttempts.filter((ts) => {
          const t = Date.parse(ts);
          return Number.isFinite(t) && nowMs - t < AUTO_RESUME_WINDOW_MS;
        })
      : [];
    if (prevAttempts.length >= AUTO_RESUME_MAX_ATTEMPTS) {
      session.autoResumeAttempts = prevAttempts;
      log(`[agy-core] Skipping auto-recover for '${session.id}': crash_loop_limit (${prevAttempts.length}/${AUTO_RESUME_MAX_ATTEMPTS})`);
      return;
    }
    const delayMs = Math.max(0, Number(autoRecoverDelayMs) || 0);
    const recoverTimer = setTimeout(() => {
      recoverTimers.delete(session.id);
      if (isShuttingDown || !isAvailable()) return;
      if (getActiveRunForSession(session.id)) return;
      if (!sessions.includes(session)) return;
      const attemptIso = new Date().toISOString();
      const recent = (Array.isArray(session.autoResumeAttempts) ? session.autoResumeAttempts : []).filter((ts) => {
        const t = Date.parse(ts);
        return Number.isFinite(t) && Date.now() - t < AUTO_RESUME_WINDOW_MS;
      });
      if (recent.length >= AUTO_RESUME_MAX_ATTEMPTS) return;
      session.autoResumeAttempts = [...recent, attemptIso];
      saveSessions();

      let prompt = "";
      let recoverImages = null;
      if (session.conversationId) {
        prompt = `[Auto-recovered after AGY crash/stall] The previous turn failed or stalled (${truncateSnippet(errorReason, 120) || "unexpected exit"}). Please check what has already been completed and finish responding to the user.`;
      } else {
        const msgs = Array.isArray(session.messages) ? session.messages : [];
        let lastUser = null;
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          if (msgs[i] && msgs[i].role === "user") {
            lastUser = msgs[i];
            break;
          }
        }
        const rawUserText = lastUser && lastUser.text ? String(lastUser.text).trim() : "";
        prompt = `[Auto-recovered after AGY crash/stall] ${rawUserText || "Please continue the previous request."}`;
        if (lastUser && Array.isArray(lastUser.images) && lastUser.images.length) {
          recoverImages = lastUser.images;
        }
      }

      if (session.conversationId) {
        reapOrphanRuns({ conversationId: session.conversationId });
      }
      log(`[agy-core] Auto-recovering session '${session.id}' (conv=${session.conversationId || "new"}, attempt=${session.autoResumeAttempts.length}/${AUTO_RESUME_MAX_ATTEMPTS})`);
      try {
        launchChatRun({
          sessionId: session.id,
          prompt,
          images: recoverImages,
          workspace: session.workspace,
          model: session.model,
          mode: session.mode,
          source: "auto-recover",
        });
      } catch (err) {
        log(`[agy-core] Failed auto-recovering session '${session.id}': ${err.message}`);
      }
    }, delayMs);
    if (recoverTimer.unref) recoverTimer.unref();
    recoverTimers.set(session.id, recoverTimer);
  }

  function resumeInterruptedSessions({ launcher = null, pump = !launcher } = {}) {
    if (!AUTO_RESUME_ENABLED || (!launcher && !isAvailable())) {
      return { ok: true, resumed: [], skipped: [], queuedPumped: false };
    }
    if (!launcher) {
      reapOrphanRuns();
    }
    const ids = pendingAutoResumeIds.splice(0);
    const queuedSessionIds = new Set(
      queue.filter((j) => j && j.status === "queued" && j.sessionId).map((j) => j.sessionId)
    );
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const resumed = [];
    const skipped = [];
    const runFn = typeof launcher === "function" ? launcher : launchChatRun;

    for (const sid of ids) {
      const s = sessions.find((x) => x && x.id === sid);
      if (!s) continue;
      if (getActiveRunForSession(s.id)) {
        skipped.push({ sessionId: s.id, reason: "already_running" });
        continue;
      }
      if (queuedSessionIds.has(s.id)) {
        skipped.push({ sessionId: s.id, reason: "queued_job" });
        continue;
      }

      const prevAttempts = Array.isArray(s.autoResumeAttempts)
        ? s.autoResumeAttempts.filter((ts) => {
            const t = Date.parse(ts);
            return Number.isFinite(t) && nowMs - t < AUTO_RESUME_WINDOW_MS;
          })
        : [];
      if (prevAttempts.length >= AUTO_RESUME_MAX_ATTEMPTS) {
        s.autoResumeAttempts = prevAttempts;
        skipped.push({ sessionId: s.id, reason: "crash_loop_limit" });
        continue;
      }

      let resumePrompt = "";
      let resumeImages = null;
      if (s.conversationId) {
        resumePrompt =
          "[Auto-resumed after Pocket Cloud agent restart] The Pocket Cloud agent restarted while your previous turn was running. Please check what has already been completed and finish any remaining work.";
      } else {
        const msgs = Array.isArray(s.messages) ? s.messages : [];
        let lastUser = null;
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          if (msgs[i] && msgs[i].role === "user") {
            lastUser = msgs[i];
            break;
          }
        }
        const rawUserText = lastUser && lastUser.text ? String(lastUser.text).trim() : "";
        resumePrompt = `[Auto-resumed after Pocket Cloud agent restart] ${rawUserText || "Please continue the previous interrupted request."}`;
        if (lastUser && Array.isArray(lastUser.images) && lastUser.images.length) {
          resumeImages = lastUser.images;
        }
      }

      s.autoResumeAttempts = [...prevAttempts, nowIso];
      saveSessions();

      try {
        runFn({
          sessionId: s.id,
          prompt: resumePrompt,
          images: resumeImages,
          workspace: s.workspace,
          model: s.model,
          mode: s.mode,
          source: "auto-resume",
        });
        log(`[agy-core] Auto-resuming interrupted session '${s.id}' (conv=${s.conversationId || "new"}, attempt=${s.autoResumeAttempts.length}/${AUTO_RESUME_MAX_ATTEMPTS})`);
        resumed.push({
          sessionId: s.id,
          conversationId: s.conversationId || null,
          attempt: s.autoResumeAttempts.length,
        });
      } catch (err) {
        log(`[agy-core] Failed auto-resuming session '${s.id}': ${err.message}`);
        skipped.push({ sessionId: s.id, reason: err.message });
      }
    }

    let queuedPumped = false;
    if (pump && queue.some((j) => j && j.status === "queued")) {
      queuedPumped = true;
      setImmediate(pumpQueue);
    }

    return { ok: true, resumed, skipped, queuedPumped };
  }

  function scheduleAutoResume(delayMs = 2500) {
    if (!AUTO_RESUME_ENABLED || !isAvailable()) return;
    if (autoResumeTimer) clearTimeout(autoResumeTimer);
    autoResumeTimer = setTimeout(() => {
      autoResumeTimer = null;
      try {
        resumeInterruptedSessions();
      } catch (err) {
        log(`[agy-core] Auto-resume error: ${err.message}`);
      }
    }, Math.max(0, Number(delayMs) || 0));
    if (autoResumeTimer.unref) autoResumeTimer.unref();
  }

  function shutdown() {
    isShuttingDown = true;
    if (autoResumeTimer) {
      clearTimeout(autoResumeTimer);
      autoResumeTimer = null;
    }
    for (const t of recoverTimers.values()) {
      clearTimeout(t);
    }
    recoverTimers.clear();
    saveSessions();
    for (const r of runs.values()) {
      if (r && r.status === "running") {
        clearRunTimers(r);
        killRunProcess(r);
      }
    }
    try {
      writeJsonAtomic(activeRunsFile, {});
    } catch {}
  }

  return {
    isAvailable,
    getActiveHarnessId,
    getActiveDriver,
    listHarnesses,
    setActiveHarness,
    onHarnessChange,
    getInfo,
    listModels,
    getUsage,
    getUsageBreakdown,
    listWorkspaces,
    resolveWorkspace,
    listSessions,
    getHiddenSessionsCount,
    getSession,
    getDefaultSessionId,
    getDefaultSession,
    setDefaultSession,
    getPushConfig,
    updatePushConfig,
    getEconomyConfig,
    updateEconomyConfig,
    getEconomyStatus,
    resolveModelForQuota,
    sendTestPush,
    sendCustomPush,
    getWebPushStatus: () => webPush.getStatus(),
    subscribeWebPush: (body) => webPush.subscribe(body),
    unsubscribeWebPush: (endpoint) => webPush.unsubscribe(endpoint),
    deliverWebPush: (payload) => webPush.sendToAll(payload),
    ackSession,
    ackAllSessions,
    createSession,
    deleteSession,
    restoreSession,
    startChatTurn,
    runOneShotPrompt,
    attachSseStream,
    onRunEvent,
    cancelRun,
    listQueue,
    enqueueJob,
    cancelJob,
    getUploadFilePath,
    saveUploadedImages,
    resumeInterruptedSessions,
    scheduleAutoResume,
    reapOrphanRuns,
    shutdown,
  };
}

function pcm16ToWavBuffer(pcmBuf, sampleRate = 16000, channels = 1, bitsPerSample = 16) {
  const buf = Buffer.isBuffer(pcmBuf) ? pcmBuf : Buffer.from(pcmBuf || "");
  if (buf.length >= 12 && buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WAVE") {
    return buf;
  }
  const sr = Math.max(8000, parseInt(sampleRate, 10) || 16000);
  const ch = Math.max(1, parseInt(channels, 10) || 1);
  const bps = Math.max(8, parseInt(bitsPerSample, 10) || 16);
  const byteRate = sr * ch * (bps / 8);
  const blockAlign = ch * (bps / 8);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + buf.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(ch, 22);
  header.writeUInt32LE(sr, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bps, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(buf.length, 40);
  return Buffer.concat([header, buf]);
}

function computePcm16Stats(audioBuf) {
  const buf = Buffer.isBuffer(audioBuf) ? audioBuf : Buffer.from(audioBuf || "");
  const isWav =
    buf.length >= 44 &&
    buf.slice(0, 4).toString("ascii") === "RIFF" &&
    buf.slice(8, 12).toString("ascii") === "WAVE";
  const pcm = isWav ? buf.slice(44) : buf;
  const samples = Math.floor(pcm.length / 2);
  if (samples <= 0) {
    return { samples: 0, durationSec: 0, rms: 0, peak: 0 };
  }
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples; i += 1) {
    const v = pcm.readInt16LE(i * 2);
    const absV = v < 0 ? -v : v;
    if (absV > peak) peak = absV;
    sumSq += v * v;
  }
  return {
    samples,
    durationSec: Number((samples / 16000).toFixed(2)),
    rms: Number(Math.sqrt(sumSq / samples).toFixed(1)),
    peak,
  };
}

function cleanWhisperTranscript(rawText, { rms } = {}) {
  const cleaned = String(rawText || "")
    .replace(/\[(?:BLANK_AUDIO|SILENCE|MUSIC|APPLAUSE|NOISE|INAUDIBLE)\]/gi, "")
    .replace(/\((?:silence|blank audio|inaudible|no speech|music)\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (typeof rms === "number" && rms < 220 && /^("?you\.?"?|thank you\.?|thanks for watching\.?|bye\.?)$/i.test(cleaned)) {
    return "";
  }
  return cleaned;
}

module.exports = {
  createAgyCore,
  isBackgroundSessionSource,
  isBackgroundSession,
  deriveCleanSessionTitle,
  shouldInjectClusterContext,
  isWaymarkWorkspace,
  parseLeadingSlashCommand,
  buildEffectivePrompt,
  parseAgyUsageOutput,
  classifySessionAttention,
  extractAttentionSnippet,
  resolveDefaultPushClickBaseUrl,
  isValidNtfyViewUrl,
  buildPocketCloudAppDeepLink,
  wrapUrlForPocketCloudApp,
  normalizePushConfig,
  sanitizeNtfyActions,
  sendNtfyNotification,
  shouldSendPushForAttention,
  buildPushPayloadForSession,
  isRecoverableRunError,
  readCompletedReplyFromTranscript,
  pcm16ToWavBuffer,
  computePcm16Stats,
  cleanWhisperTranscript,
};
