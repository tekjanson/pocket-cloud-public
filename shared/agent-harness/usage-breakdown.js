"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const WINDOW_DEFS = [
  { key: "5h", ms: 5 * 3600 * 1000, buckets: 10 },
  { key: "24h", ms: 24 * 3600 * 1000, buckets: 24 },
  { key: "7d", ms: 7 * 24 * 3600 * 1000, buckets: 28 },
];
const MAX_WINDOW_MS = 7 * 24 * 3600 * 1000;
const MAX_SOURCES_RETURNED = 16;
const MAX_PARENT_DEPTH = 5;

const SOURCE_META = {
  "pocket-cloud-ui": { bucket: "manual", key: "pocket-cloud-ui", label: "Pocket Cloud Chat" },
  "pocket-cloud-ui-chat": { bucket: "manual", key: "pocket-cloud-ui", label: "Pocket Cloud Chat" },
  "pocket-cloud": { bucket: "manual", key: "pocket-cloud-ui", label: "Pocket Cloud Chat" },
  "pocket-cloud-queue": { bucket: "manual", key: "pocket-cloud-ui", label: "Pocket Cloud Chat" },
  "pocket-call-voice": { bucket: "manual", key: "pocket-call-voice", label: "Pocket Call Voice" },
  "pocket-call": { bucket: "manual", key: "pocket-call-voice", label: "Pocket Call Voice" },
  "pocket-call-worker": { bucket: "manual", key: "pocket-call-worker", label: "Pocket Call Workers" },
  "even-caster": { bucket: "manual", key: "even-caster", label: "Even G2 Glasses" },
  "even-ai": { bucket: "manual", key: "even-caster", label: "Even G2 Glasses" },
  "even-g2-comms": { bucket: "manual", key: "even-caster", label: "Even G2 Glasses" },
  "glasses-mic": { bucket: "manual", key: "even-caster", label: "Even G2 Glasses" },
  "riddles-diary": { bucket: "manual", key: "riddles-diary", label: "Riddle's Diary" },
  "cad-studio": { bucket: "manual", key: "cad-studio", label: "CAD Studio" },
  "esp-voice": { bucket: "manual", key: "esp-voice", label: "ESP Voice" },
  "paper-caster": { bucket: "manual", key: "paper-caster", label: "Paper Caster" },
  "direct-cli": { bucket: "manual", key: "direct-cli", label: "Direct CLI / IDE" },

  "agent-studio": { bucket: "automation", key: "agent-studio", label: "Agent Studio" },
  "video-token-burner": { bucket: "automation", key: "video-token-burner", label: "Video Token Burner" },
  "video-studio-auto": { bucket: "automation", key: "video-studio-auto", label: "Video Studio Auto" },
  "video-studio-daily": { bucket: "automation", key: "video-studio-auto", label: "Video Studio Auto" },
  "video-studio-daily-paired": { bucket: "automation", key: "video-studio-auto", label: "Video Studio Auto" },
  "video-studio-engage": { bucket: "automation", key: "video-studio-auto", label: "Video Studio Auto" },
  "video-studio-autopilot": { bucket: "automation", key: "video-studio-auto", label: "Video Studio Auto" },
  guardian: { bucket: "automation", key: "guardian", label: "Guardian Self-Heal" },
  "user-twin": { bucket: "automation", key: "user-twin", label: "User Twin Hooks" },
  "kg-curate": { bucket: "automation", key: "kg-curate", label: "KG Curation" },
  "mqtt-profiler": { bucket: "automation", key: "mqtt-profiler", label: "MQTT Profiler" },
  "ai-eval-judge": { bucket: "automation", key: "ai-eval-judge", label: "AI Eval Judge" },
  "ai-eval": { bucket: "automation", key: "ai-eval-judge", label: "AI Eval Judge" },
  eval: { bucket: "automation", key: "ai-eval-judge", label: "AI Eval Judge" },
  "even-ai:bg": { bucket: "automation", key: "even-ai-bg", label: "Even G2 Background" },
  "auto-recover": { bucket: "automation", key: "cluster-auto", label: "Cluster Auto-Task" },
  "auto-resume": { bucket: "automation", key: "cluster-auto", label: "Cluster Auto-Task" },
  "headless-queue": { bucket: "automation", key: "cluster-auto", label: "Cluster Auto-Task" },
  "subagent-other": { bucket: "automation", key: "subagent-other", label: "Background Subagents" },
};

function readJsonSafe(filePath, fallback) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function titleCaseSlug(slug) {
  return String(slug || "")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function inferModelPool(model) {
  const m = String(model || "").trim();
  if (!m) return "other";
  if (/claude|opus|sonnet|haiku|gpt|o1|o3|codex/i.test(m)) return "claude";
  if (/gemini|neon|carbon|helium|hydrogen|flash|pro/i.test(m)) return "gemini";
  return "other";
}

function classifyTranscriptPrompt(firstPrompt) {
  const text = String(firstPrompt || "");
  if (!text) return "empty";
  if (text.includes("Tom Riddle's Diary") || text.includes("Riddle's Diary") || text.includes("riddles-diary")) {
    return "riddles-diary";
  }
  if (text.includes("Evaluate this ") || text.includes("eval-rubric") || text.includes("Score 1-5")) {
    return "ai-eval-judge";
  }
  if (text.includes("calibrated User Twin predictor")) {
    return "user-twin";
  }
  if (
    text.includes("Video Studio Quality Perfection Director") ||
    /\bBurner #\d+/i.test(text) ||
    text.includes("video-token-burner")
  ) {
    return "video-token-burner";
  }
  if (
    text.includes("@slopaioftheday") ||
    text.includes("comment triage & reply drafter") ||
    text.includes("video-studio-daily")
  ) {
    return "video-studio-auto";
  }
  if (text.includes("SECURITY POLICY — UNTRUSTED EXTERNAL DATA:")) {
    return "agent-studio";
  }
  if (text.includes("Pocket Call background engineering worker") || text.includes("asynchronous Pocket Call background")) {
    return "pocket-call-worker";
  }
  if (
    text.includes("Cross-Surface Continuity Capsule") ||
    text.includes("[Surface handoff: pocket-call") ||
    text.includes("You are Pocket Call") ||
    text.includes("You are Polly (Polly Pocket Cloud) — the user's real-time AI voice")
  ) {
    return "pocket-call-voice";
  }
  if (text.includes("Pocket Cloud Guardian") || text.includes("cogAssessments")) {
    return "guardian";
  }
  if (text.includes("Knowledge Graph") && /curat|contradict|proposal/i.test(text)) {
    return "kg-curate";
  }
  if (text.includes("MQTT") && /synthesiz|profile|habit/i.test(text)) {
    return "mqtt-profiler";
  }
  if (text.includes("[Surface handoff: even") || text.includes("Even Realities G2") || text.includes("even-ai")) {
    return "even-caster";
  }
  if (
    text.includes("[Background context — Pocket Cloud cluster reference.") ||
    (text.includes("Attached image") && text.includes(".cluster/agy-uploads/"))
  ) {
    return "pocket-cloud-ui-chat";
  }
  return "direct-cli";
}

function classifyExplicitSource(rawSource) {
  const src = String(rawSource || "").trim().toLowerCase();
  if (!src) return null;

  if (src.startsWith("agent-studio:")) {
    const slug = src.slice("agent-studio:".length).trim();
    if (slug) {
      return {
        bucket: "automation",
        key: `agent-studio:${slug}`,
        label: `Agent Studio: ${titleCaseSlug(slug)}`,
      };
    }
    return { ...SOURCE_META["agent-studio"] };
  }

  if (Object.prototype.hasOwnProperty.call(SOURCE_META, src)) {
    return { ...SOURCE_META[src] };
  }

  if (src.endsWith("-burner")) {
    return { ...SOURCE_META["video-token-burner"] };
  }

  if (src.startsWith("video-studio-daily")) {
    return { ...SOURCE_META["video-studio-auto"] };
  }

  if (/^(cron|schedule|auto|hook):/.test(src)) {
    const rest = src.slice(src.indexOf(":") + 1).trim();
    const prefix = src.slice(0, src.indexOf(":"));
    return {
      bucket: "automation",
      key: src,
      label: rest ? `${titleCaseSlug(prefix)}: ${titleCaseSlug(rest)}` : titleCaseSlug(prefix),
    };
  }

  return null;
}

function classifyUsageSource({ source, title, firstPrompt, systemMessage } = {}) {
  const explicit = classifyExplicitSource(source);
  if (explicit) return explicit;

  const promptText = String(firstPrompt || "").trim();
  const titleText = String(title || "").trim();
  const candidate = promptText || titleText;
  if (candidate) {
    const cat = classifyTranscriptPrompt(candidate);
    if (cat !== "empty" && Object.prototype.hasOwnProperty.call(SOURCE_META, cat)) {
      return { ...SOURCE_META[cat] };
    }
  }

  const sysText = String(systemMessage || "").trim();
  if (sysText) {
    const sysCat = classifyTranscriptPrompt(sysText);
    if (sysCat !== "empty" && sysCat !== "direct-cli" && Object.prototype.hasOwnProperty.call(SOURCE_META, sysCat)) {
      return { ...SOURCE_META[sysCat] };
    }
    if (/token[- ]burner|video-studio\/projects\//i.test(sysText)) {
      return { ...SOURCE_META["video-token-burner"] };
    }
    if (/guardian|cogAssessments/i.test(sysText)) {
      return { ...SOURCE_META.guardian };
    }
    if (/agent-studio/i.test(sysText)) {
      return { ...SOURCE_META["agent-studio"] };
    }
  }

  return { ...SOURCE_META["subagent-other"] };
}

function round1(num) {
  return Math.round(Number(num || 0) * 10) / 10;
}

function extractParentIdFromSystem(content) {
  const text = String(content || "");
  if (!text) return null;
  const m = text.match(/\bsender=([0-9a-f-]{8,})\b/i);
  return m ? m[1] : null;
}

function parseTranscriptFile(filePath, mtimeMs) {
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  let firstPrompt = "";
  let parentId = null;
  let systemSnippet = "";
  const events = [];

  for (const line of raw.split("\n")) {
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== "object") continue;

    if (!firstPrompt && (ev.source === "USER" || ev.type === "USER_INPUT") && ev.content) {
      const rawContent = String(ev.content);
      const reqMatch = rawContent.match(/<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|$)/i);
      firstPrompt = (reqMatch ? reqMatch[1] : rawContent).trim().slice(0, 4000);
      continue;
    }

    if (!firstPrompt && (ev.type === "SYSTEM_MESSAGE" || ev.source === "SYSTEM") && ev.content) {
      const c = String(ev.content);
      if (!parentId) parentId = extractParentIdFromSystem(c);
      if (!systemSnippet) systemSnippet = c.slice(0, 400);
      continue;
    }

    const inTok = Number(ev.input_tokens || 0);
    const outTok = Number(ev.output_tokens || 0);
    const cacheTok = Number(ev.cache_read_tokens || 0);
    if (ev.type === "PLANNER_RESPONSE" || inTok > 0 || outTok > 0) {
      const tsParsed = Date.parse(ev.created_at || ev.timestamp || "");
      const ts = Number.isFinite(tsParsed) && tsParsed > 0 ? tsParsed : mtimeMs;
      events.push({
        ts,
        pool: inferModelPool(ev.model),
        inTok: Number.isFinite(inTok) && inTok > 0 ? inTok : 0,
        outTok: Number.isFinite(outTok) && outTok > 0 ? outTok : 0,
        cacheTok: Number.isFinite(cacheTok) && cacheTok > 0 ? cacheTok : 0,
      });
    }
  }

  return { firstPrompt, parentId, systemSnippet, events };
}

function readSessionsArray(sessionsInput, clusterDir) {
  let raw = sessionsInput;
  if (raw === undefined || raw === null) {
    raw = readJsonSafe(path.join(clusterDir, "agy-sessions.json"), []);
  }
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.sessions)) return raw.sessions;
  if (raw && typeof raw === "object") return Object.values(raw);
  return [];
}

function readQueueArray(queueInput, clusterDir) {
  let raw = queueInput;
  if (raw === undefined || raw === null) {
    raw = readJsonSafe(path.join(clusterDir, "agy-queue.json"), []);
  }
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.jobs)) return raw.jobs;
  return [];
}

function buildConvSourceMap(sessionsArr, queueArr) {
  const map = new Map();
  for (const s of sessionsArr) {
    if (!s || typeof s !== "object" || !s.conversationId) continue;
    map.set(String(s.conversationId), {
      source: s.source || "",
      title: s.title || "",
    });
  }
  for (const j of queueArr) {
    if (!j || typeof j !== "object" || !j.conversationId) continue;
    const cid = String(j.conversationId);
    if (!map.has(cid)) {
      map.set(cid, {
        source: j.source || "",
        title: j.title || "",
      });
    }
  }
  return map;
}

function makeEmptyBucket() {
  return {
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    calls: 0,
    convSet: new Set(),
  };
}

function makeEmptyPoolStats() {
  return {
    totalTokens: 0,
    manualTokens: 0,
    automationTokens: 0,
    manualCalls: 0,
    automationCalls: 0,
  };
}

function finalizeBucket(b, totalTokens, totalCalls) {
  const useCalls = totalTokens === 0 && totalCalls > 0;
  const sharePct = useCalls
    ? round1((b.calls / totalCalls) * 100)
    : totalTokens > 0
      ? round1((b.tokens / totalTokens) * 100)
      : 0;
  return {
    tokens: b.tokens,
    inputTokens: b.inputTokens,
    outputTokens: b.outputTokens,
    cacheReadTokens: b.cacheReadTokens,
    calls: b.calls,
    conversations: b.convSet.size,
    sharePct,
  };
}

function finalizePool(p) {
  const useCalls = p.totalTokens === 0 && p.manualCalls + p.automationCalls > 0;
  const denom = useCalls ? p.manualCalls + p.automationCalls : p.totalTokens;
  const manualNum = useCalls ? p.manualCalls : p.manualTokens;
  const manualPct = denom > 0 ? round1((manualNum / denom) * 100) : 0;
  const automationPct = denom > 0 ? round1(100 - manualPct) : 0;
  return {
    totalTokens: p.totalTokens,
    manualTokens: p.manualTokens,
    automationTokens: p.automationTokens,
    manualPct,
    automationPct,
    manualCalls: p.manualCalls,
    automationCalls: p.automationCalls,
  };
}

function createUsageBreakdownTracker({
  homeDir = os.homedir(),
  clusterDir = path.join(homeDir, ".cluster"),
  cacheTtlMs = 15000,
} = {}) {
  const brainDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain");
  const fileCache = new Map();
  const parentClassCache = new Map();
  let lastResult = null;
  let lastGeneratedAtMs = 0;

  function invalidate() {
    lastResult = null;
    lastGeneratedAtMs = 0;
  }

  function readParentHeader(parentId) {
    const tPath = path.join(brainDir, parentId, ".system_generated", "logs", "transcript.jsonl");
    let st;
    try {
      st = fs.statSync(tPath);
    } catch {
      return null;
    }
    const cached = parentClassCache.get(parentId);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached;
    }
    let raw = "";
    try {
      const fd = fs.openSync(tPath, "r");
      try {
        const readLen = Math.min(st.size, 65536);
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, 0);
        raw = buf.toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
    let firstPrompt = "";
    let nextParentId = null;
    let systemSnippet = "";
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (!firstPrompt && (ev.source === "USER" || ev.type === "USER_INPUT") && ev.content) {
        const rawContent = String(ev.content);
        const reqMatch = rawContent.match(/<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|$)/i);
        firstPrompt = (reqMatch ? reqMatch[1] : rawContent).trim().slice(0, 4000);
        break;
      }
      if (!firstPrompt && (ev.type === "SYSTEM_MESSAGE" || ev.source === "SYSTEM") && ev.content) {
        const c = String(ev.content);
        if (!nextParentId) nextParentId = extractParentIdFromSystem(c);
        if (!systemSnippet) systemSnippet = c.slice(0, 400);
      }
    }
    const entry = { mtimeMs: st.mtimeMs, size: st.size, firstPrompt, parentId: nextParentId, systemSnippet };
    parentClassCache.set(parentId, entry);
    return entry;
  }

  function resolveClassification(convId, entry, scannedMap, convSourceMap, depth = 0, visited = new Set()) {
    const known = convSourceMap.get(convId);
    if (known && (known.source || known.title)) {
      const explicit = classifyExplicitSource(known.source);
      if (explicit) return explicit;
      if (entry && entry.firstPrompt) {
        return classifyUsageSource({ source: known.source, title: known.title, firstPrompt: entry.firstPrompt });
      }
      return classifyUsageSource({ source: known.source, title: known.title });
    }

    if (entry && entry.firstPrompt) {
      return classifyUsageSource({ firstPrompt: entry.firstPrompt });
    }

    if (entry && entry.parentId && depth < MAX_PARENT_DEPTH && !visited.has(entry.parentId)) {
      visited.add(convId);
      const pId = entry.parentId;
      const pScanned = scannedMap.get(pId);
      if (pScanned) {
        const inherited = resolveClassification(pId, pScanned, scannedMap, convSourceMap, depth + 1, visited);
        if (inherited && inherited.key !== "subagent-other") return inherited;
      } else {
        const pKnown = convSourceMap.get(pId);
        if (pKnown && (pKnown.source || pKnown.title)) {
          const inherited = resolveClassification(pId, null, scannedMap, convSourceMap, depth + 1, visited);
          if (inherited && inherited.key !== "subagent-other") return inherited;
        }
        const pHeader = readParentHeader(pId);
        if (pHeader) {
          const inherited = resolveClassification(pId, pHeader, scannedMap, convSourceMap, depth + 1, visited);
          if (inherited && inherited.key !== "subagent-other") return inherited;
        }
      }
    }

    return classifyUsageSource({
      firstPrompt: entry ? entry.firstPrompt : "",
      systemMessage: entry ? entry.systemSnippet : "",
    });
  }

  function getBreakdown({ force = false, sessions = null, queue = null, nowMs = Date.now() } = {}) {
    if (!force && lastResult && nowMs - lastGeneratedAtMs < cacheTtlMs && nowMs >= lastGeneratedAtMs) {
      return lastResult;
    }

    const cutoff7d = nowMs - MAX_WINDOW_MS;
    const sessionsArr = readSessionsArray(sessions, clusterDir);
    const queueArr = readQueueArray(queue, clusterDir);
    const convSourceMap = buildConvSourceMap(sessionsArr, queueArr);

    const scannedMap = new Map();
    const seenConvIds = new Set();

    if (brainDir && fs.existsSync(brainDir)) {
      let entries = [];
      try {
        entries = fs.readdirSync(brainDir, { withFileTypes: true });
      } catch {
        entries = [];
      }

      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const convId = ent.name;
        const tPath = path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
        let st;
        try {
          st = fs.statSync(tPath);
        } catch {
          continue;
        }
        if (st.mtimeMs < cutoff7d) continue;

        seenConvIds.add(convId);
        let cached = fileCache.get(convId);
        if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
          const parsed = parseTranscriptFile(tPath, st.mtimeMs);
          if (!parsed) continue;
          cached = { mtimeMs: st.mtimeMs, size: st.size, ...parsed };
          fileCache.set(convId, cached);
        }
        scannedMap.set(convId, cached);
      }
    }

    // Evict stale cache entries outside 7d window
    for (const [cid, entry] of fileCache.entries()) {
      if (!seenConvIds.has(cid) || entry.mtimeMs < cutoff7d) {
        fileCache.delete(cid);
      }
    }

    const allEvents = [];

    for (const [convId, entry] of scannedMap.entries()) {
      const cls = resolveClassification(convId, entry, scannedMap, convSourceMap);
      for (const ev of entry.events) {
        if (ev.ts < cutoff7d) continue;
        allEvents.push({
          convId,
          cls,
          ts: ev.ts,
          pool: ev.pool,
          inTok: ev.inTok,
          outTok: ev.outTok,
          cacheTok: ev.cacheTok,
        });
      }
    }

    // Session fallback for conversations not represented in brain/ (e.g. Claude Code, Codex, test fixtures)
    for (const s of sessionsArr) {
      if (!s || typeof s !== "object") continue;
      if (s.conversationId && seenConvIds.has(String(s.conversationId))) continue;
      const convId = String(s.conversationId || s.id || "");
      const cls = classifyUsageSource({ source: s.source, title: s.title });
      const msgs = Array.isArray(s.messages) ? s.messages : [];
      for (const m of msgs) {
        if (!m || m.role !== "assistant" || !m.usage || typeof m.usage !== "object") continue;
        const tsParsed = Date.parse(m.createdAt || m.at || m.ts || s.updatedAt || "");
        if (!Number.isFinite(tsParsed) || tsParsed < cutoff7d) continue;
        const inTok = Number(m.usage.input_tokens || m.usage.inputTokens || 0);
        const outTok = Number(m.usage.output_tokens || m.usage.outputTokens || 0);
        const cacheTok = Number(m.usage.cache_read_tokens || m.usage.cacheReadTokens || 0);
        allEvents.push({
          convId: convId || `sess:${tsParsed}`,
          cls,
          ts: tsParsed,
          pool: inferModelPool(m.model || s.model),
          inTok: Number.isFinite(inTok) && inTok > 0 ? inTok : 0,
          outTok: Number.isFinite(outTok) && outTok > 0 ? outTok : 0,
          cacheTok: Number.isFinite(cacheTok) && cacheTok > 0 ? cacheTok : 0,
        });
      }
    }

    const windows = {};
    for (const w of WINDOW_DEFS) {
      const wCutoff = nowMs - w.ms;
      const total = makeEmptyBucket();
      const manual = makeEmptyBucket();
      const automation = makeEmptyBucket();
      const pools = {
        gemini: makeEmptyPoolStats(),
        claude: makeEmptyPoolStats(),
        other: makeEmptyPoolStats(),
      };
      const sourceMap = new Map();
      const bucketMs = w.ms / w.buckets;
      const timeline = Array.from({ length: w.buckets }, (_, i) => ({
        start: new Date(wCutoff + i * bucketMs).toISOString(),
        manual: 0,
        automation: 0,
        calls: 0,
      }));
      const convMap = new Map();

      for (const ev of allEvents) {
        if (ev.ts < wCutoff) continue;
        const bi = Math.min(w.buckets - 1, Math.max(0, Math.floor((ev.ts - wCutoff) / bucketMs)));
        const tlb = timeline[bi];
        tlb[ev.cls.bucket === "automation" ? "automation" : "manual"] += ev.inTok + ev.outTok;
        tlb.calls += 1;
        let cEntry = convMap.get(ev.convId);
        if (!cEntry) {
          cEntry = { id: ev.convId, sourceKey: ev.cls.key, label: ev.cls.label, bucket: ev.cls.bucket, tokens: 0, calls: 0, lastTs: 0 };
          convMap.set(ev.convId, cEntry);
        }
        cEntry.tokens += ev.inTok + ev.outTok;
        cEntry.calls += 1;
        if (ev.ts > cEntry.lastTs) cEntry.lastTs = ev.ts;
        const tok = ev.inTok + ev.outTok;
        const isAuto = ev.cls.bucket === "automation";
        const targetBucket = isAuto ? automation : manual;

        for (const b of [total, targetBucket]) {
          b.tokens += tok;
          b.inputTokens += ev.inTok;
          b.outputTokens += ev.outTok;
          b.cacheReadTokens += ev.cacheTok;
          b.calls += 1;
          b.convSet.add(ev.convId);
        }

        const p = pools[ev.pool] || pools.other;
        p.totalTokens += tok;
        if (isAuto) {
          p.automationTokens += tok;
          p.automationCalls += 1;
        } else {
          p.manualTokens += tok;
          p.manualCalls += 1;
        }

        let sEntry = sourceMap.get(ev.cls.key);
        if (!sEntry) {
          sEntry = {
            key: ev.cls.key,
            label: ev.cls.label,
            bucket: ev.cls.bucket,
            tokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            calls: 0,
            convSet: new Set(),
            pools: { gemini: 0, claude: 0, other: 0 },
            lastTs: 0,
            timeline: new Array(w.buckets).fill(0),
          };
          sourceMap.set(ev.cls.key, sEntry);
        }
        sEntry.tokens += tok;
        sEntry.inputTokens += ev.inTok;
        sEntry.outputTokens += ev.outTok;
        sEntry.cacheReadTokens += ev.cacheTok;
        sEntry.calls += 1;
        sEntry.convSet.add(ev.convId);
        sEntry.pools[ev.pool] = (sEntry.pools[ev.pool] || 0) + tok;
        sEntry.timeline[bi] += tok;
        if (ev.ts > sEntry.lastTs) sEntry.lastTs = ev.ts;
      }

      const useCalls = total.tokens === 0 && total.calls > 0;
      const finTotal = finalizeBucket(total, total.tokens, total.calls);
      const finManual = finalizeBucket(manual, total.tokens, total.calls);
      const finAuto = finalizeBucket(automation, total.tokens, total.calls);
      if (total.tokens > 0 || total.calls > 0) {
        finAuto.sharePct = round1(Math.max(0, 100 - finManual.sharePct));
      }

      const sources = Array.from(sourceMap.values())
        .sort((a, b) => (b.tokens - a.tokens) || (b.calls - a.calls))
        .slice(0, MAX_SOURCES_RETURNED)
        .map((sEntry) => {
          const isAuto = sEntry.bucket === "automation";
          const bucketRef = isAuto ? automation : manual;
          const sharePct = useCalls
            ? round1((sEntry.calls / total.calls) * 100)
            : total.tokens > 0
              ? round1((sEntry.tokens / total.tokens) * 100)
              : 0;
          const bucketSharePct = useCalls
            ? bucketRef.calls > 0
              ? round1((sEntry.calls / bucketRef.calls) * 100)
              : 0
            : bucketRef.tokens > 0
              ? round1((sEntry.tokens / bucketRef.tokens) * 100)
              : 0;
          return {
            key: sEntry.key,
            label: sEntry.label,
            bucket: sEntry.bucket,
            tokens: sEntry.tokens,
            inputTokens: sEntry.inputTokens,
            outputTokens: sEntry.outputTokens,
            cacheReadTokens: sEntry.cacheReadTokens,
            calls: sEntry.calls,
            conversations: sEntry.convSet.size,
            sharePct,
            bucketSharePct,
            pools: sEntry.pools,
            timeline: sEntry.timeline,
            topConversations: Array.from(convMap.values())
              .filter((c) => c.sourceKey === sEntry.key)
              .sort((a, b) => b.tokens - a.tokens)
              .slice(0, 5)
              .map((c) => ({ id: c.id, tokens: c.tokens, calls: c.calls, lastAt: c.lastTs > 0 ? new Date(c.lastTs).toISOString() : null })),
            lastAt: sEntry.lastTs > 0 ? new Date(sEntry.lastTs).toISOString() : null,
          };
        });

      windows[w.key] = {
        window: w.key,
        total: finTotal,
        manual: finManual,
        automation: finAuto,
        pools: {
          gemini: finalizePool(pools.gemini),
          claude: finalizePool(pools.claude),
          other: finalizePool(pools.other),
        },
        sources,
        timeline,
        bucketMs,
      };
    }

    lastResult = {
      generatedAt: new Date(nowMs).toISOString(),
      windows,
    };
    lastGeneratedAtMs = nowMs;
    return lastResult;
  }

  return {
    getBreakdown,
    invalidate,
  };
}

function computeUsageBreakdown({
  homeDir = os.homedir(),
  clusterDir = path.join(homeDir, ".cluster"),
  sessions = null,
  queue = null,
  nowMs = Date.now(),
} = {}) {
  return createUsageBreakdownTracker({ homeDir, clusterDir, cacheTtlMs: 0 }).getBreakdown({
    force: true,
    sessions,
    queue,
    nowMs,
  });
}

module.exports = {
  inferModelPool,
  classifyTranscriptPrompt,
  classifyExplicitSource,
  classifyUsageSource,
  createUsageBreakdownTracker,
  computeUsageBreakdown,
};
