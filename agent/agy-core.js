"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

const MAX_SESSIONS = 50;
const MAX_RUNS = 30;
const MAX_QUEUE_ITEMS = 80;
const USAGE_CACHE_TTL_MS = 120000;
const USAGE_FORCE_MIN_GAP_MS = 5000;
const AUTO_RESUME_ENABLED = process.env.AGY_AUTO_RESUME !== "0";
const AUTO_RESUME_MAX_ATTEMPTS = 2;
const AUTO_RESUME_WINDOW_MS = 15 * 60 * 1000;
const AUTO_RESUME_MAX_AGE_MS = 30 * 60 * 1000;
const DEFAULT_RUN_TIMEOUT_MS = Math.max(0, parseInt(process.env.AGY_RUN_TIMEOUT_MS || "0", 10) || 0);
const DEFAULT_MODEL = process.env.AGY_MODEL || "gemini-pro-orchestrator-neon";
const DEFAULT_NTFY_SERVER_URL = "https://ntfy.sh";
const DEFAULT_PUSH_CLICK_BASE_URL = "http://pocket-cloud.local:8080";
const DEFAULT_MODELS = [
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
  { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
  { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
];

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

function extractAttentionSnippet(text, error, tools) {
  if (error) {
    const firstLine = String(error).split(/\r?\n/).find((l) => l.trim()) || String(error);
    return truncateSnippet(firstLine, 120);
  }
  const rawText = String(text || "");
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

  const flagged = Boolean(s.flagged);
  const isCancelled = Boolean(lastAssistant && lastAssistant.status === "cancelled");
  const needsAttention = flagged || (unread && Boolean(lastAssistant) && !isCancelled);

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

function summarizeParams(params) {
  if (!params || typeof params !== "object") return "";
  try {
    const str = JSON.stringify(params);
    return str.length > 160 ? str.slice(0, 157) + "..." : str;
  } catch {
    return "";
  }
}

const CLUSTER_TOPIC_RE =
  /\b(pocket[\s-]?cloud|clusterctl|cluster[\s-]?(agent|bridge|guardian|status|nodes|health|mesh|power|energy|fleet|overview)|guardian|zrp-?12|node-red|zigbee2mqtt|mosquitto|tailscale|runit|waymark\.local|pocket-cloud\.local)\b/i;

function shouldInjectClusterContext(prompt) {
  return CLUSTER_TOPIC_RE.test(String(prompt || ""));
}

function isWaymarkWorkspace(workspacePath) {
  const raw = String(workspacePath || "").trim();
  if (!raw) return false;
  return /^waymark$/i.test(path.basename(raw));
}

function buildEffectivePrompt({ cleanPrompt, session = null, getClusterContext = null, nowMs = Date.now(), images = [] } = {}) {
  let promptStr = String(cleanPrompt || "").trim();
  if (!promptStr && Array.isArray(images) && images.length) {
    promptStr = images.length === 1 ? "Please inspect the attached image and describe what you see." : "Please inspect the attached images and describe what you see.";
  }
  if (Array.isArray(images) && images.length) {
    const refs = images.map((img) => `- [${img.name || "image"}](file://${img.path})`).join("\n");
    const imgBlock = [
      `Attached image${images.length > 1 ? "s" : ""}:`,
      refs,
      `(Please use your read_file tool to inspect the image file${images.length > 1 ? "s" : ""} to understand and answer the user's request.)`,
    ].join("\n");
    promptStr = `${imgBlock}\n\n${promptStr}`;
  }

  const blocks = [];
  let injected = false;
  let waymarkHintInjected = false;

  if (shouldInjectClusterContext(promptStr) && typeof getClusterContext === "function") {
    const lastInjectMs = session && session.clusterContextInjectedAt ? Date.parse(session.clusterContextInjectedAt) : 0;
    if (!(lastInjectMs > 0 && nowMs - lastInjectMs < 300000)) {
      let ctx = "";
      try {
        ctx = String(getClusterContext() || "").trim();
      } catch {
        ctx = "";
      }
      if (ctx) {
        blocks.push(
          "[Background context — Pocket Cloud cluster reference. You are a general-purpose AGY coding assistant; use this cluster context ONLY because the user mentioned the cluster/infrastructure in this message. Keep your focus strictly on what the user asked.]",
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
    return { effectivePrompt: promptStr, injected: false, waymarkHintInjected: false };
  }
  const effectivePrompt = [...blocks, "", promptStr].join("\n");
  return { effectivePrompt, injected, waymarkHintInjected };
}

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

function parseAgyUsageOutput(rawStdout) {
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

function normalizePushConfig(raw = {}) {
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
  let clickBaseUrl =
    src.clickBaseUrl === ""
      ? ""
      : String(src.clickBaseUrl || DEFAULT_PUSH_CLICK_BASE_URL).trim().replace(/\/+$/, "");
  if (clickBaseUrl && !/^https?:\/\//i.test(clickBaseUrl)) {
    clickBaseUrl = DEFAULT_PUSH_CLICK_BASE_URL;
  }
  return {
    enabled: Boolean(src.enabled),
    provider: "ntfy",
    serverUrl,
    topic,
    token,
    mode,
    clickBaseUrl,
  };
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
  if (clickUrl && /^https?:\/\//i.test(String(clickUrl))) {
    body.click = String(clickUrl);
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

function shouldSendPushForAttention(pushCfg, attentionKind) {
  if (!pushCfg || !pushCfg.enabled || !pushCfg.topic) return false;
  if (pushCfg.mode === "attention") {
    return ["error", "permission", "question", "plan"].includes(attentionKind);
  }
  return ["error", "permission", "question", "plan", "completed"].includes(attentionKind);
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
  return {
    priority: isUrgent ? 4 : 3,
    tags,
    title: `AGY ${label}: ${sessTitle}`,
    message: `${wsPrefix}${snippet}`,
    clickUrl: clickBase ? `${clickBase}/#agy` : "",
  };
}

function createAgyCore({ clusterDir, homeDir, nodeId, onIdeaComment, getClusterContext = null, log = console.log, fetchImpl = null } = {}) {
  const resolvedHome = homeDir || os.homedir() || "/tmp";
  const resolvedClusterDir = clusterDir || path.join(resolvedHome, ".cluster");
  const sessionsFile = path.join(resolvedClusterDir, "agy-sessions.json");
  const queueFile = path.join(resolvedClusterDir, "agy-queue.json");
  const usageFile = path.join(resolvedClusterDir, "agy-usage.json");
  const prefsFile = path.join(resolvedClusterDir, "agy-prefs.json");

  let cachedBinary = null;
  let cachedVersion = null;
  let versionChecked = false;
  let cachedModels = null;
  let lastModelsMs = 0;
  let cachedUsage = loadUsageCache();
  let usageInvalidated = false;
  let usageInFlight = null;

  let pendingAutoResumeIds = [];
  let autoResumeTimer = null;
  let sessions = loadSessions();
  let queue = loadQueue();
  let prefs = loadPrefs();
  const runs = new Map();
  let queuePumpActive = false;

  function loadPrefs() {
    const raw = readJsonSafe(prefsFile, {});
    return {
      defaultWorkSessionId: raw && typeof raw.defaultWorkSessionId === "string" ? raw.defaultWorkSessionId : null,
      push: normalizePushConfig(raw && raw.push),
      updatedAt: raw && raw.updatedAt ? raw.updatedAt : null,
    };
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
    const p = normalizePushConfig(prefs.push);
    return {
      enabled: p.enabled,
      provider: p.provider,
      serverUrl: p.serverUrl,
      topic: p.topic,
      hasToken: Boolean(p.token),
      mode: p.mode,
      clickBaseUrl: p.clickBaseUrl,
      subscribeUrl: p.topic ? `${p.serverUrl}/${p.topic}` : "",
    };
  }

  function updatePushConfig(patch = {}) {
    const prev = normalizePushConfig(prefs.push);
    const input = patch && typeof patch === "object" ? { ...patch } : {};
    if (input.clearToken === true) {
      input.token = "";
    } else if (typeof input.token !== "string" || input.token === "") {
      input.token = prev.token;
    }
    if (input.generateTopic === true) {
      input.topic = `pocket-cloud-agy-${crypto.randomBytes(6).toString("hex")}`;
    }
    prefs.push = normalizePushConfig({ ...prev, ...input });
    savePrefs();
    return { ok: true, push: getPushConfig() };
  }

  async function sendTestPush(overrides = {}) {
    const prev = normalizePushConfig(prefs.push);
    const ov = overrides && typeof overrides === "object" ? overrides : {};
    const merged = normalizePushConfig({
      ...prev,
      ...(typeof ov.serverUrl === "string" && ov.serverUrl.trim() ? { serverUrl: ov.serverUrl } : {}),
      ...(typeof ov.topic === "string" && ov.topic.trim() ? { topic: ov.topic } : {}),
      ...(typeof ov.token === "string" && ov.token.trim() ? { token: ov.token } : {}),
      ...(typeof ov.clickBaseUrl === "string" ? { clickBaseUrl: ov.clickBaseUrl } : {}),
      enabled: true,
    });
    if (!merged.topic) {
      return { ok: false, error: "No ntfy topic configured" };
    }
    const clickUrl = merged.clickBaseUrl ? `${merged.clickBaseUrl}/#agy` : "";
    return await sendNtfyNotification({
      serverUrl: merged.serverUrl,
      topic: merged.topic,
      token: merged.token,
      title: "Pocket Cloud AGY — Test Alert",
      message: "iPhone push notifications are connected!",
      priority: 3,
      tags: ["white_check_mark", "iphone"],
      clickUrl,
      fetchImpl: fetchImpl || global.fetch,
    });
  }

  function getDefaultSessionId() {
    if (!prefs.defaultWorkSessionId) return null;
    const found = sessions.find((s) => s && s.id === prefs.defaultWorkSessionId);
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
  }

  function loadSessions() {
    const raw = readJsonSafe(sessionsFile, []);
    if (!Array.isArray(raw)) return [];
    let dirty = false;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    for (const s of raw) {
      if (!s || !Array.isArray(s.messages)) continue;
      let sessionTouched = false;
      let latestInterruptedMs = NaN;
      for (const m of s.messages) {
        if (m && m.role === "assistant" && m.status === "streaming") {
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
    if (sessions.length > MAX_SESSIONS) {
      const evicted = sessions.slice(MAX_SESSIONS);
      sessions = sessions.slice(0, MAX_SESSIONS);
      for (const s of evicted) {
        if (s && s.id) cleanupUploadsForKey(s.id);
      }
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

  function buildChildEnv() {
    const env = { ...process.env };
    delete env.NODE_CHANNEL_FD;
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.PORT;
    env.HOME = resolvedHome;
    env.POCKET_CLOUD_AGY = "1";
    const defaultClusterRepo =
      [
        path.resolve(__dirname, ".."),
        path.join(resolvedHome, "Documents", "Code", "pocket-cloud"),
        path.join(resolvedHome, "Documents", "Code", "pocket-cloud-public"),
      ].find((p) => fs.existsSync(path.join(p, "scripts", "clusterctl"))) ||
      path.join(resolvedHome, "Documents", "Code", "pocket-cloud");
    const clusterRepo = process.env.CLUSTER_REPO_ROOT
      || (fs.existsSync(path.join(defaultClusterRepo, "scripts", "clusterctl")) ? defaultClusterRepo : "");
    if (clusterRepo) {
      env.POCKET_CLOUD_CLUSTER_REPO = clusterRepo;
    }
    if (process.platform === "win32") {
      env.USERPROFILE = resolvedHome;
      return env;
    }
    const localBin = path.join(resolvedHome, ".local", "bin");
    const parts = String(env.PATH || "/usr/local/bin:/usr/bin:/bin")
      .split(path.delimiter)
      .filter(Boolean);
    for (const p of ["/usr/local/bin", localBin]) {
      if (!parts.includes(p)) parts.unshift(p);
    }
    env.PATH = parts.join(path.delimiter);
    return env;
  }

  function resolveAgyBinary() {
    if (cachedBinary && fs.existsSync(cachedBinary.bin)) return cachedBinary;
    if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
      cachedBinary = {
        bin: process.env.AGY_BIN,
        useShell: process.platform === "win32" && /\.(cmd|bat)$/i.test(process.env.AGY_BIN),
      };
      return cachedBinary;
    }
    const pathDirs = String(process.env.PATH || process.env.Path || "")
      .split(path.delimiter)
      .filter(Boolean);
    if (process.platform === "win32") {
      const winDirs = [
        ...pathDirs,
        path.win32.join(resolvedHome, ".local", "bin"),
        process.env.LOCALAPPDATA ? path.win32.join(process.env.LOCALAPPDATA, "Programs", "antigravity") : "",
        process.env.LOCALAPPDATA ? path.win32.join(process.env.LOCALAPPDATA, "antigravity", "bin") : "",
      ].filter(Boolean);
      for (const dir of winDirs) {
        const exe = path.win32.join(dir, "agy.exe");
        if (fs.existsSync(exe)) return (cachedBinary = { bin: exe, useShell: false });
      }
      for (const dir of winDirs) {
        for (const ext of ["agy.cmd", "agy.bat"]) {
          const cmd = path.win32.join(dir, ext);
          if (fs.existsSync(cmd)) return (cachedBinary = { bin: cmd, useShell: true });
        }
      }
      return null;
    }

    const isRemoteAgyShim = (filePath) => {
      try {
        const fd = fs.openSync(filePath, "r");
        try {
          const buf = Buffer.alloc(256);
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          return buf.slice(0, n).toString("utf8").includes("POCKET_CLOUD_AGY_REMOTE_SHIM");
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return false;
      }
    };

    const candidates = [
      path.join(resolvedHome, ".local", "bin"),
      "/usr/local/bin",
      "/opt/homebrew/bin",
      ...pathDirs,
    ];
    for (const dir of candidates) {
      const full = path.join(dir, "agy");
      try {
        fs.accessSync(full, fs.constants.X_OK);
        if (isRemoteAgyShim(full)) continue;
        cachedBinary = { bin: full, useShell: false };
        return cachedBinary;
      } catch {}
    }
    return null;
  }

  function getAgyVersion() {
    if (versionChecked) return cachedVersion;
    versionChecked = true;
    const resolved = resolveAgyBinary();
    if (!resolved) return null;
    try {
      const { execFileSync } = require("child_process");
      const out = execFileSync(resolved.bin, ["--version"], {
        timeout: 2500,
        encoding: "utf8",
        env: buildChildEnv(),
        stdio: ["ignore", "pipe", "ignore"],
      });
      const m = String(out || "").match(/(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/);
      cachedVersion = m ? m[1] : String(out || "").trim() || null;
    } catch {
      cachedVersion = null;
    }
    return cachedVersion;
  }

  function isAvailable() {
    return Boolean(resolveAgyBinary());
  }

  let cachedWorkspaces = null;
  let lastWorkspacesMs = 0;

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

  function resolveWorkspace(requested) {
    const workspaces = listWorkspaces();
    const fallback = workspaces[0].path;
    if (!requested || typeof requested !== "string") return fallback;
    const trimmed = requested.trim();
    if (!trimmed) return fallback;
    if (trimmed === "General (Home ~)") return resolvedHome;

    const byName = workspaces.find((w) => w.name === trimmed || w.path === trimmed);
    if (byName) return byName.path;

    const homeRoot = path.resolve(resolvedHome);
    const abs = path.resolve(trimmed);
    if (abs !== homeRoot && !abs.startsWith(homeRoot + path.sep)) {
      throw new Error(`Workspace path must stay inside '${homeRoot}'`);
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`Workspace '${trimmed}' does not exist`);
    }
    return abs;
  }

  function listModels(force = false) {
    const now = Date.now();
    if (!force && cachedModels && now - lastModelsMs < 600000) {
      return Promise.resolve({ ok: true, defaultModel: DEFAULT_MODEL, models: cachedModels });
    }
    const resolved = resolveAgyBinary();
    if (!resolved) {
      return Promise.resolve({ ok: true, defaultModel: DEFAULT_MODEL, models: DEFAULT_MODELS, fallback: true });
    }
    return new Promise((resolve) => {
      execFile(
        resolved.bin,
        ["models"],
        { timeout: 8000, env: buildChildEnv(), shell: resolved.useShell, windowsHide: true },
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
              cachedModels = parsed;
              lastModelsMs = Date.now();
              return resolve({ ok: true, defaultModel: DEFAULT_MODEL, models: cachedModels });
            }
          }
          resolve({
            ok: true,
            defaultModel: DEFAULT_MODEL,
            models: cachedModels || DEFAULT_MODELS,
            fallback: !cachedModels,
          });
        }
      );
    });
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
      s.updatedAt || "",
      s.lastSeenAt || "",
      s.lastCompletedAt || "",
      s.flagged ? "1" : "0",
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
      source: s.source || "pocket-cloud",
      ideaId: s.ideaId || null,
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

  function listSessions() {
    return sessions.map(summarizeSession);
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

  function createSession({ title, workspace, model, mode = "auto", source = "pocket-cloud", ideaId = null } = {}) {
    const wsPath = resolveWorkspace(workspace);
    const now = new Date().toISOString();
    const session = {
      id: `agy-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      title: String(title || "New AGY Chat").trim().slice(0, 120) || "New AGY Chat",
      conversationId: null,
      workspace: wsPath,
      workspaceName: path.basename(wsPath),
      model: String(model || DEFAULT_MODEL).trim() || DEFAULT_MODEL,
      mode: ["auto", "plan", "safe"].includes(mode) ? mode : "auto",
      source: source || "pocket-cloud",
      ideaId: ideaId || null,
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    sessions.unshift(session);
    saveSessions();
    return session;
  }

  function deleteSession(id) {
    const before = sessions.length;
    sessions = sessions.filter((s) => s.id !== id);
    if (sessions.length === before) return false;
    if (prefs.defaultWorkSessionId === id) {
      prefs.defaultWorkSessionId = null;
      savePrefs();
    }
    cleanupUploadsForKey(id);
    saveSessions();
    return true;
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
    if (run && run.child) killChildTree(run.child);
  }

  function runOneShotPrompt({
    prompt,
    workspace = null,
    model = null,
    mode = "safe",
    disableSlashCommands = false,
    timeoutMs = 120000,
  } = {}) {
    const resolved = resolveAgyBinary();
    if (!resolved) {
      return Promise.resolve({
        ok: false,
        text: "",
        durationSec: 0,
        model: model || DEFAULT_MODEL,
        usage: null,
        error: `'agy' CLI binary not found on node '${nodeId}'`,
      });
    }
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) {
      return Promise.resolve({ ok: false, text: "", durationSec: 0, model: model || DEFAULT_MODEL, usage: null, error: "Missing prompt" });
    }

    const effectiveModel = String(model || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    const effectiveMode = ["auto", "plan", "safe"].includes(mode) ? mode : "safe";
    const wsPath = workspace ? resolveWorkspace(workspace) : resolvedHome;

    const args = ["--output-format", "stream-json", "--model", effectiveModel];
    if (disableSlashCommands) {
      args.push("--disable-slash-commands");
    }
    if (effectiveMode === "plan") {
      args.push("--mode", "plan", "--dangerously-skip-permissions");
    } else if (effectiveMode === "auto") {
      args.push("--dangerously-skip-permissions");
    }
    args.push(`-p=${cleanPrompt}`);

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

      const child = spawn(resolved.bin, args, {
        cwd: wsPath,
        env: buildChildEnv(),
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
        const line = rawLine.trim();
        if (!line) return;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (ev.event === "step_update" && ev.step_update && ev.step_update.text_delta) {
          text += ev.step_update.text_delta;
        } else if (ev.event === "result" && ev.result) {
          const r = ev.result;
          if (typeof r.response === "string" && r.response && (!text || r.response.length >= text.length)) {
            text = r.response;
          }
          if (typeof r.duration_seconds === "number") durationSec = Number(r.duration_seconds.toFixed(2));
          if (r.usage) usage = r.usage;
        }
      };

      const finish = (code) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (lineBuf.trim()) parseLine(lineBuf);
        if (durationSec == null) durationSec = Number(((Date.now() - startMs) / 1000).toFixed(2));
        if (timedOut) {
          return resolve({ ok: false, text, durationSec, model: effectiveModel, usage, error: `Timed out after ${Math.round(effectiveTimeoutMs / 1000)}s` });
        }
        if (code !== 0) {
          return resolve({ ok: false, text, durationSec, model: effectiveModel, usage, error: stderrBuf.trim() || errText || `agy exited with code ${code}` });
        }
        invalidateUsageCache();
        return resolve({ ok: Boolean(text.trim()), text: text.trim(), durationSec, model: effectiveModel, usage, error: text.trim() ? null : "Empty response from AGY" });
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
    images = null,
    workspace = null,
    model = null,
    mode = "auto",
    source = "pocket-cloud",
    via = null,
    ideaId = null,
    timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
  } = {}) {
    const resolved = resolveAgyBinary();
    if (!resolved) {
      throw new Error(`'agy' CLI binary not found on node '${nodeId}'`);
    }
    const cleanPrompt = String(prompt || "").trim();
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
          title: "Whisper Flow · Work Session",
          workspace: preferredWs,
          model: model || DEFAULT_MODEL,
          mode: effectiveMode,
          source,
          ideaId,
        });
        prefs.defaultWorkSessionId = session.id;
        savePrefs();
      } else {
        const autoTitle = cleanPrompt.split(/\r?\n/)[0].slice(0, 72) || (hasImages ? "Image Analysis" : "AGY Chat");
        session = createSession({
          title: autoTitle,
          workspace,
          model: model || DEFAULT_MODEL,
          mode: effectiveMode,
          source,
          ideaId,
        });
      }
    } else {
      if (workspace) {
        session.workspace = resolveWorkspace(workspace);
        session.workspaceName = path.basename(session.workspace);
      }
      if (model) session.model = String(model).trim();
      if (mode) session.mode = effectiveMode;
    }

    const savedImages = hasImages ? saveUploadedImages(session.id, images) : [];
    if (!cleanPrompt && !savedImages.length) {
      throw new Error("Missing prompt or valid image attachments");
    }
    const nowIso = new Date().toISOString();
    const { effectivePrompt, injected, waymarkHintInjected } = buildEffectivePrompt({
      cleanPrompt,
      session,
      getClusterContext,
      images: savedImages,
    });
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
      durationSec: null,
      usage: null,
      error: null,
      createdAt: nowIso,
    };
    session.messages.push(userMsg, assistantMsg);
    session.lastSeenAt = nowIso;
    session.flagged = false;
    session.updatedAt = nowIso;
    saveSessions();

    const args = ["--output-format", "stream-json", "--model", session.model];
    if (session.conversationId) {
      args.push("--conversation", session.conversationId);
    }
    if (session.mode === "plan") {
      args.push("--mode", "plan", "--dangerously-skip-permissions");
    } else if (session.mode === "auto") {
      args.push("--dangerously-skip-permissions");
    }
    const sessionHasImages =
      savedImages.length > 0 ||
      (Array.isArray(session.messages) && session.messages.some((m) => Array.isArray(m.images) && m.images.length > 0));
    if (sessionHasImages) {
      const safeSessionId = String(session.id).replace(/[^a-zA-Z0-9_-]/g, "");
      if (safeSessionId) {
        const sessUploadsDir = path.join(uploadsDir, safeSessionId);
        if (fs.existsSync(sessUploadsDir)) {
          args.push("--add-dir", sessUploadsDir);
        }
      }
    }
    // Always attach prompt directly with '=' so flags or leading dashes never break parsing
    args.push(`-p=${effectivePrompt}`);

    const runId = `run-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const run = {
      runId,
      sessionId: session.id,
      status: "running",
      cancelled: false,
      timedOut: false,
      currentTool: null,
      events: [],
      listeners: new Set(),
      child: null,
      startedAt: nowIso,
      finishedAt: null,
    };
    pruneOldRuns();
    runs.set(runId, run);

    let lineBuf = "";
    let stderrBuf = "";
    const toolMap = new Map();

    const child = spawn(resolved.bin, args, {
      cwd: session.workspace,
      env: buildChildEnv(),
      shell: resolved.useShell,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    run.child = child;

    const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : 0;
    const timer = effectiveTimeoutMs > 0
      ? setTimeout(() => {
          run.timedOut = true;
          killRunProcess(run);
        }, effectiveTimeoutMs)
      : null;
    if (timer && timer.unref) timer.unref();

    function handleStdoutLine(rawLine) {
      const line = rawLine.trim();
      if (!line) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        emitRunEvent(run, { type: "notice", text: line });
        return;
      }

      if (ev.event === "init") {
        if (ev.conversation_id && ev.conversation_id !== session.conversationId) {
          session.conversationId = ev.conversation_id;
          saveSessions();
        }
        emitRunEvent(run, {
          type: "init",
          runId,
          sessionId: session.id,
          conversationId: session.conversationId,
          model: (ev.init && ev.init.model) || session.model,
          cwd: (ev.init && ev.init.cwd) || session.workspace,
        });
        return;
      }

      if (ev.event === "step_update") {
        const su = ev.step_update || {};
        const convFromStep = ev.conversation_id || su.conversation_id || null;
        if (convFromStep && !session.conversationId) {
          session.conversationId = convFromStep;
          saveSessions();
        }
        if (su.text_delta) {
          assistantMsg.text += su.text_delta;
          emitRunEvent(run, { type: "delta", text: su.text_delta });
        }
        if (su.thinking_delta) {
          assistantMsg.thinking += su.thinking_delta;
          emitRunEvent(run, { type: "thinking", text: su.thinking_delta });
        }
        if (su.step_type === "tool" && su.tool_name) {
          const stepKey = su.step_index != null ? String(su.step_index) : `${su.tool_name}-${toolMap.size}`;
          const prev = toolMap.get(stepKey) || {};
          const ti = su.tool_info || {};
          const errMsg = ti.error && ti.error.message ? String(ti.error.message) : null;
          const entry = {
            stepIndex: su.step_index ?? null,
            name: su.tool_name,
            state: su.state || prev.state || "ACTIVE",
            params: summarizeParams(ti.parameters) || prev.params || "",
            error: errMsg || prev.error || null,
          };
          if (!toolMap.has(stepKey)) {
            assistantMsg.tools.push(entry);
          } else {
            Object.assign(prev, entry);
          }
          toolMap.set(stepKey, assistantMsg.tools[assistantMsg.tools.length - 1] || entry);
          run.currentTool = entry.name;
          emitRunEvent(run, { type: "tool", tool: entry });
        }
        return;
      }

      if (ev.event === "result") {
        const r = ev.result || {};
        if (r.conversation_id) session.conversationId = r.conversation_id;
        if (typeof r.response === "string" && r.response && (!assistantMsg.text || r.response.length > assistantMsg.text.length)) {
          assistantMsg.text = r.response;
        }
        if (typeof r.duration_seconds === "number") assistantMsg.durationSec = Number(r.duration_seconds.toFixed(2));
        if (r.usage) assistantMsg.usage = r.usage;
        if (Array.isArray(r.denied_actions) && r.denied_actions.length && !assistantMsg.error) {
          assistantMsg.error = `Action required higher permission (${r.denied_actions.map((d) => d.action || d.display_name).join(", ")})`;
        }
      }
    }

    child.stdout.on("data", (chunk) => {
      lineBuf += chunk.toString("utf8");
      let nl;
      while ((nl = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        handleStdoutLine(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 16384) stderrBuf += chunk.toString("utf8");
    });

    const waitPromise = new Promise((resolveDone) => {
      let finalized = false;
      const finalize = (code) => {
        if (finalized) return;
        finalized = true;
        if (timer) clearTimeout(timer);
        if (lineBuf.trim()) handleStdoutLine(lineBuf);

        let finalType = "done";
        if (run.cancelled) {
          run.status = "cancelled";
          assistantMsg.status = "cancelled";
          assistantMsg.error = "Cancelled by user";
          finalType = "cancelled";
        } else if (run.timedOut) {
          run.status = "error";
          assistantMsg.status = "error";
          assistantMsg.error = `Timed out after ${Math.round(effectiveTimeoutMs / 1000)}s`;
          finalType = "error";
        } else if (code !== 0) {
          run.status = "error";
          assistantMsg.status = "error";
          assistantMsg.error = stderrBuf.trim() || assistantMsg.error || `agy exited with code ${code}`;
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
        assistantMsg.finishedAt = doneAt;
        session.lastCompletedAt = doneAt;
        session.updatedAt = doneAt;
        saveSessions();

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
        if (finalType !== "cancelled" && shouldSendPushForAttention(prefs.push, payload.session && payload.session.attentionKind)) {
          const pushPayload = buildPushPayloadForSession(session, payload.session, prefs.push);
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
        closeRunListeners(run);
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
        prompt: next.prompt,
        images: next.images || null,
        workspace: next.workspace,
        model: next.model,
        mode: next.mode,
        source: next.source || "headless-queue",
        ideaId: next.ideaId || null,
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

        if (next.ideaId && next.autoCommentIdea && typeof onIdeaComment === "function" && (finalStatus === "done" || finalStatus === "error")) {
          const header = `[AGY ${next.mode}/${next.model}${next.durationSec != null ? ` • ${next.durationSec}s` : ""}${next.sessionId ? ` • session:${next.sessionId}` : ""}]`;
          const body = finalStatus === "done"
            ? (fullText || "(completed with empty output)")
            : `Task ${finalStatus}: ${next.error || "failed"}${fullText ? "\n" + fullText : ""}`;
          const commentText = `${header}\n${body}`;
          await Promise.resolve(
            onIdeaComment(next.ideaId, commentText.length > 1850 ? commentText.slice(0, 1847) + "..." : commentText)
          );
        }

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
    return queue.slice().reverse();
  }

  function enqueueJob({
    title,
    prompt,
    images = null,
    workspace,
    model,
    mode = "plan",
    ideaId = null,
    autoCommentIdea = true,
    source = "pocket-cloud",
  } = {}) {
    if (!isAvailable()) {
      throw new Error(`'agy' CLI binary not found on node '${nodeId}'`);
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
    const job = {
      id: jobId,
      title: String(title || cleanPrompt.split(/\r?\n/)[0] || (savedImages.length ? "Image Task" : "AGY Task")).trim().slice(0, 120),
      prompt: cleanPrompt,
      images: savedImages.length ? savedImages : null,
      workspace: wsPath,
      workspaceName: path.basename(wsPath),
      model: String(model || DEFAULT_MODEL).trim() || DEFAULT_MODEL,
      mode: ["auto", "plan", "safe"].includes(mode) ? mode : "plan",
      ideaId: ideaId || null,
      autoCommentIdea: autoCommentIdea !== false,
      source: source || "pocket-cloud",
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
    const resolved = resolveAgyBinary();
    if (!resolved) {
      return Promise.resolve({
        ok: false,
        available: false,
        hostNodeId: nodeId,
        cached: false,
        stale: false,
        fetchedAt: null,
        description: "",
        groups: [],
        summary: null,
        rawText: "",
        error: `'agy' CLI binary not found on node '${nodeId}'`,
      });
    }

    const buildCacheResponse = (stale = false, error = null) => ({
      ok: true,
      available: true,
      hostNodeId: nodeId,
      cached: true,
      stale,
      ...(error ? { error } : {}),
      fetchedAt: cachedUsage.fetchedAt,
      description: cachedUsage.description,
      groups: cachedUsage.groups,
      summary: cachedUsage.summary,
      rawText: cachedUsage.rawText,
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

    const args = ["--output-format", "json"];
    if (!resolved.useShell) {
      args.push("--settings", JSON.stringify({ disableSlashCommands: false }));
    }
    args.push("--print-timeout", "20s", "-p=/usage");

    usageInFlight = new Promise((resolve) => {
      execFile(
        resolved.bin,
        args,
        {
          cwd: resolvedHome,
          timeout: 22000,
          maxBuffer: 2 * 1024 * 1024,
          env: buildChildEnv(),
          shell: resolved.useShell,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          usageInFlight = null;
          try {
            if (err && !String(stdout || "").trim()) {
              throw new Error(String(stderr || err.message || "Failed running agy /usage").trim());
            }
            const parsed = parseAgyUsageOutput(stdout);
            const fetchedAtMs = Date.now();
            const fetchedAt = new Date(fetchedAtMs).toISOString();
            cachedUsage = {
              description: parsed.description,
              groups: parsed.groups,
              summary: parsed.summary,
              rawText: parsed.rawText,
              fetchedAt,
              fetchedAtMs,
            };
            usageInvalidated = false;
            try {
              writeJsonAtomic(usageFile, {
                description: parsed.description,
                groups: parsed.groups,
                summary: parsed.summary,
                rawText: parsed.rawText,
                fetchedAt,
              });
            } catch (writeErr) {
              log(`[agy-core] failed saving usage cache: ${writeErr.message}`);
            }
            return resolve({
              ok: true,
              available: true,
              hostNodeId: nodeId,
              cached: false,
              stale: false,
              fetchedAt,
              description: parsed.description,
              groups: parsed.groups,
              summary: parsed.summary,
              rawText: parsed.rawText,
            });
          } catch (parseErr) {
            const errDetail = String(stderr || "").trim();
            const errMsg = errDetail && errDetail !== parseErr.message
              ? `${parseErr.message} (${errDetail.split(/\r?\n/)[0]})`
              : parseErr.message || "Failed to fetch agy /usage";
            if (cachedUsage) {
              return resolve(buildCacheResponse(true, errMsg));
            }
            return resolve({
              ok: false,
              available: true,
              hostNodeId: nodeId,
              cached: false,
              stale: false,
              fetchedAt: null,
              description: "",
              groups: [],
              summary: null,
              rawText: "",
              error: errMsg,
            });
          }
        }
      );
    });

    return usageInFlight;
  }

  function getInfo() {
    const resolved = resolveAgyBinary();
    const pending = queue.filter((j) => j.status === "queued" || j.status === "running").length;
    const summaries = sessions.map(summarizeSession);
    const activeRunsCount = summaries.filter((s) => s.runStatus === "running").length;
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
    return {
      binary: resolved ? resolved.bin : null,
      agyVersion: getAgyVersion(),
      defaultModel: DEFAULT_MODEL,
      defaultSessionId: defSession ? defSession.id : null,
      defaultSessionTitle: defSession ? defSession.title : null,
      workspaceRoot: process.env.AGY_WORKSPACES_ROOT || path.join(resolvedHome, "Documents", "Code"),
      sessionsCount: sessions.length,
      activeRunsCount,
      attentionCount: attentionAll.length,
      attentionSessions,
      queuePendingCount: pending,
      queueTotalCount: queue.length,
      runTimeoutMs: DEFAULT_RUN_TIMEOUT_MS,
      push: getPushConfig(),
    };
  }

  function resumeInterruptedSessions({ launcher = null, pump = !launcher } = {}) {
    if (!AUTO_RESUME_ENABLED || (!launcher && !isAvailable())) {
      return { ok: true, resumed: [], skipped: [], queuedPumped: false };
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

  return {
    isAvailable,
    getInfo,
    listModels,
    getUsage,
    listWorkspaces,
    listSessions,
    getSession,
    getDefaultSessionId,
    getDefaultSession,
    setDefaultSession,
    getPushConfig,
    updatePushConfig,
    sendTestPush,
    ackSession,
    ackAllSessions,
    createSession,
    deleteSession,
    startChatTurn,
    runOneShotPrompt,
    attachSseStream,
    cancelRun,
    listQueue,
    enqueueJob,
    cancelJob,
    getUploadFilePath,
    saveUploadedImages,
    resumeInterruptedSessions,
    scheduleAutoResume,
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
  shouldInjectClusterContext,
  isWaymarkWorkspace,
  buildEffectivePrompt,
  parseAgyUsageOutput,
  classifySessionAttention,
  extractAttentionSnippet,
  normalizePushConfig,
  sendNtfyNotification,
  shouldSendPushForAttention,
  buildPushPayloadForSession,
  pcm16ToWavBuffer,
  computePcm16Stats,
  cleanWhisperTranscript,
};
