#!/usr/bin/env node
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

let sqliteMod = null;
try {
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

function trimStr(val, maxLen = 260) {
  const s = String(val || "").replace(/\s+/g, " ").trim();
  if (!maxLen || s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function parseJsonSafe(raw, fallback = null) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function parseTimestampMs(raw) {
  if (!raw) return 0;
  const normalized = String(raw).trim().replace(" ", "T");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function normalizeTitleKey(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function resolveClusterToken(opts = {}) {
  if (opts.clusterToken) return String(opts.clusterToken).trim();
  if (process.env.CLUSTER_TOKEN) return String(process.env.CLUSTER_TOKEN).trim();
  const nodeEnvPath = opts.nodeEnvPath || path.join(os.homedir(), ".cluster", "node.env");
  try {
    if (fs.existsSync(nodeEnvPath)) {
      const lines = fs.readFileSync(nodeEnvPath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const m = line.match(/^\s*(?:export\s+)?CLUSTER_TOKEN\s*=\s*(.+?)\s*$/);
        if (m && m[1]) {
          return m[1].replace(/^['"]|['"]$/g, "").trim();
        }
      }
    }
  } catch {}
  return "";
}

function extractWorkerKindFromPrompt(firstUserText) {
  const m = String(firstUserText || "").match(/background engineering worker\s*\(([^)]+)\)/i);
  return m && m[1] ? m[1].trim().toLowerCase() : "";
}

function extractTaskTitleFromPrompt(firstUserText, fallbackTitle = "") {
  const text = String(firstUserText || "");
  const m = text.match(/^Task Title:\s*(.+)$/m);
  if (m && m[1] && m[1].trim()) {
    return trimStr(m[1].trim(), 120);
  }
  const cleanFallback = String(fallbackTitle || "").trim();
  if (cleanFallback && !/^You are an asynchronous Pocket Call background engineering worker/i.test(cleanFallback)) {
    return trimStr(cleanFallback, 100);
  }
  const briefMatch = text.match(/Task Brief:\s*\n+([^\n]+)/i);
  if (briefMatch && briefMatch[1]) {
    return trimStr(briefMatch[1], 100);
  }
  return trimStr(cleanFallback || text, 100);
}

function extractJsonObjectFromText(rawText) {
  const s = String(rawText || "").trim();
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced && fenced[1] ? fenced[1].trim() : s;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
  } catch {
    return null;
  }
}

function extractSpokenSummary(lastAssistantText) {
  const raw = String(lastAssistantText || "").trim();
  if (!raw) return "";
  const parsed = extractJsonObjectFromText(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (typeof parsed.spokenSummary === "string" && parsed.spokenSummary.trim()) {
      return trimStr(parsed.spokenSummary, 320);
    }
    if (typeof parsed.summary === "string" && parsed.summary.trim()) {
      return trimStr(parsed.summary, 320);
    }
  }
  const stripped = raw.replace(/```[\s\S]*?```/g, " ").trim();
  return trimStr(stripped || raw, 280);
}

function collectPocketCallDb({
  callsDbPath = path.join(os.homedir(), ".cluster", "data", "pocket-call", "calls.db"),
  callId = "",
  callLimit = 5,
  workloadLimit = 15,
  memoryLimit = 15,
} = {}) {
  const result = {
    available: false,
    path: callsDbPath,
    calls: [],
    workloads: [],
    memories: [],
    note: "",
  };
  if (!sqliteMod) {
    result.note = "node:sqlite unavailable";
    return result;
  }
  if (!fs.existsSync(callsDbPath)) {
    result.note = `calls.db not found at ${callsDbPath}`;
    return result;
  }

  let db = null;
  try {
    db = new sqliteMod.DatabaseSync(callsDbPath, { readOnly: true });
    const callRows = db
      .prepare(
        `SELECT id, title, status, workspace, brief_json, summary, turn_count, started_at, ended_at, updated_at
         FROM call_sessions ORDER BY updated_at DESC LIMIT ?`
      )
      .all(Math.max(1, Number(callLimit) || 5));

    const recentCallIdsForTurns = new Set(callRows.slice(0, 3).map((r) => r.id));
    if (callId) recentCallIdsForTurns.add(String(callId));

    const turnsStmt = db.prepare(
      `SELECT role, text, model, created_at FROM turns WHERE call_id = ? ORDER BY created_at DESC LIMIT 8`
    );

    result.calls = callRows.map((row) => {
      const turns = recentCallIdsForTurns.has(row.id)
        ? turnsStmt
            .all(row.id)
            .reverse()
            .map((t) => ({
              role: t.role,
              text: trimStr(t.text, 260),
              model: t.model || "",
              createdAt: t.created_at,
            }))
        : [];
      return {
        id: row.id,
        title: row.title || "Untitled Call",
        status: row.status || "unknown",
        workspace: row.workspace || "",
        brief: parseJsonSafe(row.brief_json, null),
        summary: trimStr(row.summary || "", 260),
        turnCount: Number(row.turn_count || 0),
        startedAt: row.started_at,
        endedAt: row.ended_at || null,
        updatedAt: row.updated_at,
        turns,
      };
    });

    if (callId && !result.calls.some((c) => c.id === callId)) {
      const targetRow = db
        .prepare(
          `SELECT id, title, status, workspace, brief_json, summary, turn_count, started_at, ended_at, updated_at
           FROM call_sessions WHERE id = ?`
        )
        .get(String(callId));
      if (targetRow) {
        const turns = turnsStmt
          .all(targetRow.id)
          .reverse()
          .map((t) => ({
            role: t.role,
            text: trimStr(t.text, 260),
            model: t.model || "",
            createdAt: t.created_at,
          }));
        result.calls.unshift({
          id: targetRow.id,
          title: targetRow.title || "Untitled Call",
          status: targetRow.status || "unknown",
          workspace: targetRow.workspace || "",
          brief: parseJsonSafe(targetRow.brief_json, null),
          summary: trimStr(targetRow.summary || "", 260),
          turnCount: Number(targetRow.turn_count || 0),
          startedAt: targetRow.started_at,
          endedAt: targetRow.ended_at || null,
          updatedAt: targetRow.updated_at,
          turns,
        });
      }
    }

    const wlRows = db
      .prepare(
        `SELECT id, call_id, title, kind, status, workspace, agy_session_id, result_summary, error, progress_note, created_at, updated_at, resolved_at
         FROM workloads ORDER BY created_at DESC LIMIT ?`
      )
      .all(Math.max(1, Number(workloadLimit) || 15));

    result.workloads = wlRows.map((w) => ({
      id: w.id,
      callId: w.call_id || "",
      title: w.title || "",
      kind: w.kind || "implement",
      status: w.status || "pending_approval",
      workspace: w.workspace || "",
      agySessionId: w.agy_session_id || "",
      resultSummary: trimStr(w.result_summary || "", 280),
      error: trimStr(w.error || "", 200),
      progressNote: trimStr(w.progress_note || "", 180),
      createdAt: w.created_at,
      updatedAt: w.updated_at,
      resolvedAt: w.resolved_at || null,
    }));

    const memRows = db
      .prepare(
        `SELECT id, call_id, kind, content, importance, updated_at
         FROM memories WHERE archived = 0 ORDER BY importance DESC, updated_at DESC LIMIT ?`
      )
      .all(Math.max(1, Number(memoryLimit) || 15));

    result.memories = memRows.map((m) => ({
      id: m.id,
      callId: m.call_id || "",
      kind: m.kind || "note",
      content: trimStr(m.content || "", 240),
      importance: Number(m.importance || 1),
      updatedAt: m.updated_at,
    }));

    result.available = true;
  } catch (err) {
    result.note = err && err.message ? err.message : "Failed to read calls.db";
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
  return result;
}

function collectAgySessions({
  agySessionsPath = path.join(os.homedir(), ".cluster", "agy-sessions.json"),
  hours = 48,
  sessionLimit = 12,
  nowMs = Date.now(),
} = {}) {
  const result = {
    available: false,
    path: agySessionsPath,
    totalCount: 0,
    pocketCallSessions: [],
    otherSessions: [],
    allNormalized: [],
    note: "",
  };

  if (!fs.existsSync(agySessionsPath)) {
    result.note = `agy-sessions.json not found at ${agySessionsPath}`;
    return result;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(agySessionsPath, "utf8"));
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray(raw && raw.sessions)
        ? raw.sessions
        : raw && typeof raw === "object"
          ? Object.values(raw)
          : [];

    result.totalCount = list.length;
    const cutoffMs = nowMs - Math.max(1, Number(hours) || 48) * 3600 * 1000;

    const sorted = [...list]
      .filter((s) => s && typeof s === "object")
      .sort((a, b) => {
        const tb = parseTimestampMs(b.updatedAt || b.createdAt);
        const ta = parseTimestampMs(a.updatedAt || a.createdAt);
        return tb - ta;
      });

    let windowed = sorted.filter((s) => parseTimestampMs(s.updatedAt || s.createdAt) >= cutoffMs);
    if (windowed.length === 0 && sorted.length > 0) {
      windowed = sorted.slice(0, 8);
      result.note = `No sessions within ${hours}h window; fell back to top ${windowed.length} most recent.`;
    }

    const normalized = windowed.map((s) => {
      const msgs = Array.isArray(s.messages) ? s.messages : [];
      const firstUser = msgs.find((m) => m && m.role === "user");
      const lastUser = [...msgs].reverse().find((m) => m && m.role === "user");
      const lastAsst = [...msgs].reverse().find((m) => m && m.role === "assistant");

      const firstUserText = firstUser ? String(firstUser.text || firstUser.content || "") : "";
      const lastUserText = lastUser ? String(lastUser.text || lastUser.content || "") : "";
      const lastAssistantText = lastAsst ? String(lastAsst.text || lastAsst.content || "") : "";

      const source = String(s.source || "").trim();
      const workspaceName = String(s.workspaceName || s.workspace || "").trim();
      const isPocketCall =
        source.toLowerCase().startsWith("pocket-call") ||
        workspaceName.toLowerCase().includes("pocket-call");

      const taskTitle = isPocketCall
        ? extractTaskTitleFromPrompt(firstUserText, s.title)
        : trimStr(s.title || firstUserText || s.id, 100);
      const workerKind = extractWorkerKindFromPrompt(firstUserText);
      const assistantSummary = extractSpokenSummary(lastAssistantText);
      const completed = Boolean(s.lastCompletedAt || lastAssistantText.trim().length > 0);

      return {
        id: s.id || "",
        source: source || "unknown",
        workspace: workspaceName,
        model: s.model || "",
        title: taskTitle,
        workerKind,
        isPocketCall,
        completed,
        msgCount: msgs.length,
        lastUserSnippet: trimStr(lastUserText, 180),
        assistantSummary,
        createdAt: s.createdAt || null,
        updatedAt: s.updatedAt || null,
        lastCompletedAt: s.lastCompletedAt || null,
      };
    });

    const lim = Math.max(1, Number(sessionLimit) || 12);
    result.allNormalized = normalized;
    result.pocketCallSessions = normalized.filter((s) => s.isPocketCall).slice(0, lim);
    result.otherSessions = normalized.filter((s) => !s.isPocketCall).slice(0, lim);
    result.available = true;
  } catch (err) {
    result.note = err && err.message ? err.message : "Failed to parse agy-sessions.json";
  }
  return result;
}

function reconcileWorkloadsWithAgy(workloads = [], agySessions = []) {
  const byId = new Map();
  const byTitle = new Map();

  for (const s of agySessions) {
    if (!s) continue;
    if (s.id) byId.set(s.id, s);
    const key = normalizeTitleKey(s.title);
    if (key) {
      if (!byTitle.has(key)) byTitle.set(key, []);
      byTitle.get(key).push(s);
    }
  }

  const reconciled = [];
  for (const wl of workloads) {
    if (!wl) continue;
    const status = String(wl.status || "").toLowerCase();
    if (status !== "running" && status !== "failed") continue;

    let match = wl.agySessionId ? byId.get(wl.agySessionId) || null : null;
    if (!match) {
      const key = normalizeTitleKey(wl.title);
      const candidates = key ? byTitle.get(key) || [] : [];
      const wlMs = parseTimestampMs(wl.createdAt || wl.updatedAt);
      let bestDiff = Infinity;
      for (const c of candidates) {
        const sMs = parseTimestampMs(c.createdAt || c.updatedAt);
        const diff = wlMs && sMs ? Math.abs(sMs - wlMs) : 0;
        if (diff <= 15 * 60 * 1000 && diff < bestDiff) {
          bestDiff = diff;
          match = c;
        }
      }
    }

    if (match && match.completed && match.assistantSummary) {
      reconciled.push({
        workloadId: wl.id,
        title: wl.title,
        kind: wl.kind,
        callsDbStatus: wl.status,
        agySessionId: match.id,
        agyStatus: "completed",
        completedAt: match.lastCompletedAt || match.updatedAt || null,
        summary: match.assistantSummary,
      });
    }
  }
  return reconciled;
}

function formatWorkspaceUris(raw) {
  const parsed = parseJsonSafe(raw, null);
  if (Array.isArray(parsed) && parsed.length > 0) {
    return parsed
      .map((u) => String(u || "").replace(/^file:\/\//, ""))
      .filter(Boolean)
      .join(", ");
  }
  return String(raw || "").replace(/^file:\/\//, "");
}

function collectCliConversations({
  cliDbPath = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversation_summaries.db"),
  hours = 48,
  limit = 12,
  nowMs = Date.now(),
} = {}) {
  const result = {
    available: false,
    path: cliDbPath,
    conversations: [],
    filteredWarmCount: 0,
    note: "",
  };

  if (!sqliteMod) {
    result.note = "node:sqlite unavailable";
    return result;
  }
  if (!fs.existsSync(cliDbPath)) {
    result.note = `conversation_summaries.db not found at ${cliDbPath}`;
    return result;
  }

  let db = null;
  try {
    db = new sqliteMod.DatabaseSync(cliDbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source
         FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 40`
      )
      .all();

    const cutoffMs = nowMs - Math.max(1, Number(hours) || 48) * 3600 * 1000;
    const maxItems = Math.max(1, Number(limit) || 12);

    for (const r of rows) {
      const previewRaw = String(r.preview || "");
      const steps = Number(r.step_count || 0);
      if (
        (previewRaw.startsWith("You are Polly (Polly Pocket Cloud)") ||
          previewRaw.startsWith("You are Pocket Call — the user's real-time voice engineering partner")) &&
        steps <= 2
      ) {
        result.filteredWarmCount += 1;
        continue;
      }
      const modMs = parseTimestampMs(r.last_modified_time);
      if (modMs && modMs < cutoffMs) continue;

      result.conversations.push({
        id: r.conversation_id,
        title: trimStr(r.title || "", 90),
        preview: trimStr(previewRaw, 180),
        stepCount: steps,
        lastModified: r.last_modified_time,
        workspaces: formatWorkspaceUris(r.workspace_uris),
        status: String(r.status || "").replace(/^CASCADE_RUN_STATUS_/, ""),
        source: r.source || "",
      });

      if (result.conversations.length >= maxItems) break;
    }
    result.available = true;
  } catch (err) {
    result.note = err && err.message ? err.message : "Failed to read conversation_summaries.db";
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
  return result;
}

function collectGitRepos({
  reposDir = path.join(os.homedir(), "Documents", "Code"),
  repos = null,
  hours = 48,
  commitLimit = 6,
  nowMs = Date.now(),
} = {}) {
  const result = {
    available: false,
    reposDir,
    repos: [],
    note: "",
  };

  const repoPaths = [];
  if (Array.isArray(repos) && repos.length > 0) {
    for (const p of repos) {
      if (p && fs.existsSync(path.join(p, ".git"))) repoPaths.push(p);
    }
  } else if (reposDir && fs.existsSync(reposDir)) {
    try {
      for (const ent of fs.readdirSync(reposDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const full = path.join(reposDir, ent.name);
        if (fs.existsSync(path.join(full, ".git"))) {
          repoPaths.push(full);
        }
      }
    } catch (err) {
      result.note = err && err.message ? err.message : "Failed to scan reposDir";
      return result;
    }
  } else {
    result.note = `Repos directory not found: ${reposDir}`;
    return result;
  }

  const cutoffMs = nowMs - Math.max(1, Number(hours) || 48) * 3600 * 1000;
  const maxCommits = Math.max(1, Number(commitLimit) || 6);

  for (const repoPath of repoPaths) {
    try {
      let branch = "HEAD";
      try {
        branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
          cwd: repoPath,
          timeout: 3000,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      } catch {
        branch = "(no commits)";
      }

      const statusRaw = execFileSync("git", ["status", "--porcelain"], {
        cwd: repoPath,
        timeout: 3000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const dirtyFiles = statusRaw
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean);

      let logRaw = "";
      try {
        logRaw = execFileSync("git", ["log", "-n", String(maxCommits), "--format=%h%x1f%cI%x1f%s"], {
          cwd: repoPath,
          timeout: 3000,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        logRaw = "";
      }

      const commits = logRaw
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [hash, date, ...subjectParts] = line.split("\x1f");
          const subject = subjectParts.join(" ").trim();
          const ms = parseTimestampMs(date);
          return {
            hash: hash || "",
            date: date || "",
            subject: trimStr(subject, 140),
            withinWindow: Boolean(ms && ms >= cutoffMs),
          };
        });

      const latestMs = commits.length ? parseTimestampMs(commits[0].date) : 0;
      result.repos.push({
        name: path.basename(repoPath),
        path: repoPath,
        branch: branch || "HEAD",
        dirtyCount: dirtyFiles.length,
        dirtySample: dirtyFiles.slice(0, 8),
        commits,
        latestCommitMs: latestMs,
      });
    } catch (err) {
      result.repos.push({
        name: path.basename(repoPath),
        path: repoPath,
        branch: "?",
        dirtyCount: 0,
        dirtySample: [],
        commits: [],
        latestCommitMs: 0,
        error: err && err.message ? err.message : "git failed",
      });
    }
  }

  result.repos.sort((a, b) => (b.latestCommitMs || 0) - (a.latestCommitMs || 0));
  result.available = true;
  return result;
}

function readGuardianFallback(guardianPath) {
  if (!guardianPath || !fs.existsSync(guardianPath)) return null;
  try {
    const g = JSON.parse(fs.readFileSync(guardianPath, "utf8"));
    const recentIncidents = Array.isArray(g.recentIncidents)
      ? g.recentIncidents.slice(0, 5)
      : Array.isArray(g.alerts)
        ? g.alerts.slice(0, 5)
        : [];
    return {
      mode: g.mode || "auto",
      mood: g.mood || g.lastMood || "unknown",
      headline: g.lastHeadline ? trimStr(g.lastHeadline, 140) : "",
      lastRunAt: g.lastRunAt || g.lastAiRunAt || g.lastSampleAt || g.updatedAt || null,
      alertCount: Number(g.alertCount || recentIncidents.length || 0),
      recentIncidents: recentIncidents.map((x) => trimStr(typeof x === "string" ? x : x.summary || x.title || JSON.stringify(x), 140)),
    };
  } catch {
    return null;
  }
}

async function collectClusterStatus({
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  clusterToken = "",
  nodeEnvPath = path.join(os.homedir(), ".cluster", "node.env"),
  peersPath = path.join(os.homedir(), ".cluster", "peers.json"),
  appsPath = path.join(os.homedir(), ".cluster", "apps.json"),
  guardianStatePath = path.join(os.homedir(), ".cluster", "guardian-state.json"),
  noHttp = false,
  fetchFn = null,
} = {}) {
  const cluster = {
    source: "none",
    available: false,
    leader: "",
    onlineNodes: 0,
    totalNodes: 0,
    offlineNodes: [],
    asleepEndpoints: [],
    powerWatts: null,
    runningApps: 0,
    totalApps: 0,
    runningDockerContainers: 0,
    dockerContainers: 0,
    alertCount: 0,
    nodeAlerts: [],
    appsSample: [],
    guardian: readGuardianFallback(guardianStatePath),
    note: "",
  };

  const doFetch = fetchFn || global.fetch;
  if (!noHttp && typeof doFetch === "function") {
    try {
      const token = resolveClusterToken({ clusterToken, nodeEnvPath });
      const cleanUrl = String(clusterAgentUrl || "http://127.0.0.1:8080").replace(/\/+$/, "");
      const res = await doFetch(`${cleanUrl}/api/cluster/overview`, {
        headers: token ? { "X-Cluster-Token": token } : {},
        signal: AbortSignal.timeout(2500),
      });
      if (res && res.ok) {
        const data = await res.json().catch(() => ({}));
        const sum = data.summary || {};
        const nodes = Array.isArray(data.nodes) ? data.nodes : [];
        const isAsleepEndpoint = (n) =>
          Boolean(n && (n.isEndpoint === true || n.nodeClass === "endpoint" || n.presence === "asleep"));
        const offlineNodes = nodes
          .filter((n) => n && !n.online && !isAsleepEndpoint(n))
          .map((n) => n.nodeId || n.hostname || "unknown");
        const asleepEndpoints = nodes
          .filter((n) => n && !n.online && isAsleepEndpoint(n))
          .map((n) => n.nodeId || n.hostname || "unknown");
        const nodeAlerts = [];
        for (const n of nodes) {
          if (n && Array.isArray(n.healthAlerts) && n.healthAlerts.length > 0) {
            nodeAlerts.push({
              nodeId: n.nodeId || n.hostname || "unknown",
              alerts: n.healthAlerts.slice(0, 4).map((a) => trimStr(typeof a === "string" ? a : a.message || a.title || JSON.stringify(a), 140)),
            });
          }
        }
        cluster.source = "http";
        cluster.available = true;
        cluster.leader = (data.ha && data.ha.leader) || data.servedBy || "";
        cluster.onlineNodes = Number(sum.onlineNodes ?? nodes.filter((n) => n && n.online).length);
        cluster.totalNodes = Number(sum.totalNodes ?? nodes.length);
        cluster.offlineNodes = offlineNodes;
        cluster.asleepEndpoints = asleepEndpoints;
        cluster.powerWatts = typeof sum.powerWatts === "number" ? sum.powerWatts : null;
        cluster.runningApps = Number(sum.runningApps ?? 0);
        cluster.totalApps = Number(sum.totalApps ?? 0);
        cluster.runningDockerContainers = Number(sum.runningDockerContainers ?? 0);
        cluster.dockerContainers = Number(sum.dockerContainers ?? 0);
        cluster.alertCount = Number(sum.alertCount ?? nodeAlerts.length);
        cluster.nodeAlerts = nodeAlerts;
        if (Array.isArray(data.apps)) {
          cluster.appsSample = data.apps.slice(0, 12).map((a) => ({
            id: a.id || a.name || "",
            host: a.primaryHost || a.host || "",
            port: a.port || null,
            running: Boolean(a.running || a.status === "running"),
          }));
        }
        return cluster;
      }
      cluster.note = `cluster-agent HTTP ${res ? res.status : 0}; using local fallback`;
    } catch (err) {
      cluster.note = `${err && err.message ? err.message : "cluster-agent unreachable"}; using local fallback`;
    }
  } else if (noHttp) {
    cluster.note = "HTTP skipped (--no-http); using local files";
  }

  try {
    if (fs.existsSync(peersPath)) {
      const peersRaw = JSON.parse(fs.readFileSync(peersPath, "utf8"));
      const peersList = Array.isArray(peersRaw) ? peersRaw : Array.isArray(peersRaw.peers) ? peersRaw.peers : Object.values(peersRaw || {});
      cluster.totalNodes = peersList.length;
      cluster.onlineNodes = peersList.filter((p) => p && (p.online === true || p.status === "online")).length;
      const isEpPeer = (p) =>
        Boolean(p && (p.isEndpoint === true || p.nodeClass === "endpoint" || p.presence === "asleep"));
      cluster.offlineNodes = peersList
        .filter((p) => p && p.online === false && !isEpPeer(p))
        .map((p) => p.nodeId || p.id || p.hostname || "unknown");
      cluster.asleepEndpoints = peersList
        .filter((p) => p && p.online === false && isEpPeer(p))
        .map((p) => p.nodeId || p.id || p.hostname || "unknown");
      cluster.source = "files";
      cluster.available = true;
    }
    if (fs.existsSync(appsPath)) {
      const appsRaw = JSON.parse(fs.readFileSync(appsPath, "utf8"));
      const appsList = Array.isArray(appsRaw) ? appsRaw : Array.isArray(appsRaw.apps) ? appsRaw.apps : Object.values(appsRaw || {});
      cluster.totalApps = appsList.length;
      cluster.runningApps = appsList.filter((a) => a && (a.running || a.status === "running")).length;
      cluster.appsSample = appsList.slice(0, 12).map((a) => ({
        id: a.id || a.name || "",
        host: a.primaryHost || a.host || "",
        port: a.port || null,
        running: Boolean(a.running || a.status === "running"),
      }));
      if (cluster.source === "none") cluster.source = "files";
      cluster.available = true;
    }
  } catch (err) {
    cluster.note = err && err.message ? err.message : "Failed to read cluster fallback files";
  }

  return cluster;
}

async function gatherPocketCallContext(opts = {}) {
  const hours = Math.max(1, Number(opts.hours) || 48);
  const nowMs = opts.nowMs || Date.now();
  const generatedAt = new Date(nowMs).toISOString();

  const pocketCall = collectPocketCallDb({
    callsDbPath: opts.callsDbPath,
    callId: opts.callId,
    callLimit: opts.callLimit,
    workloadLimit: opts.workloadLimit,
    memoryLimit: opts.memoryLimit,
  });

  const agySessions = collectAgySessions({
    agySessionsPath: opts.agySessionsPath,
    hours,
    sessionLimit: opts.sessionLimit,
    nowMs,
  });

  const reconciledWorkloads = reconcileWorkloadsWithAgy(
    pocketCall.workloads,
    agySessions.allNormalized
  );

  const cliConversations = collectCliConversations({
    cliDbPath: opts.cliDbPath,
    hours,
    limit: opts.cliLimit,
    nowMs,
  });

  const gitRepos = collectGitRepos({
    reposDir: opts.reposDir,
    repos: opts.repos,
    hours,
    commitLimit: opts.commitLimit,
    nowMs,
  });

  const cluster = await collectClusterStatus({
    clusterAgentUrl: opts.clusterAgentUrl,
    clusterToken: opts.clusterToken,
    nodeEnvPath: opts.nodeEnvPath,
    peersPath: opts.peersPath,
    appsPath: opts.appsPath,
    guardianStatePath: opts.guardianStatePath,
    noHttp: Boolean(opts.noHttp),
    fetchFn: opts.fetchFn,
  });

  return {
    generatedAt,
    hours,
    reconciledWorkloads,
    pocketCall,
    agySessions: {
      available: agySessions.available,
      path: agySessions.path,
      totalCount: agySessions.totalCount,
      pocketCallSessions: agySessions.pocketCallSessions,
      otherSessions: agySessions.otherSessions,
      note: agySessions.note,
    },
    cliConversations,
    gitRepos,
    cluster,
  };
}

function formatMarkdown(snap) {
  const lines = [];
  lines.push(`# Pocket Call Context Snapshot (${snap.generatedAt}, window=${snap.hours}h)`);
  lines.push("");

  if (snap.reconciledWorkloads && snap.reconciledWorkloads.length > 0) {
    lines.push("## 1. Reconciled Worker Drift (Completed in AGY, Stale in Pocket Call)");
    for (const r of snap.reconciledWorkloads) {
      lines.push(
        `- **${r.title}** (${r.kind}, \`${r.workloadId}\`): \`calls.db\`=\`${r.callsDbStatus}\` -> **AGY completed** (\`${r.agySessionId}\` at ${r.completedAt || "recent"}): ${r.summary}`
      );
    }
    lines.push("");
  } else {
    lines.push("## 1. Reconciled Worker Drift");
    lines.push("- None detected (Pocket Call `calls.db` matches AGY completion state).");
    lines.push("");
  }

  lines.push("## 2. Recent Pocket Call Sessions, Memories & Workloads");
  if (!snap.pocketCall.available) {
    lines.push(`- Unavailable: ${snap.pocketCall.note || "unknown error"}`);
  } else {
    if (snap.pocketCall.calls.length === 0) {
      lines.push("- No recorded call sessions.");
    } else {
      for (const c of snap.pocketCall.calls) {
        lines.push(`- Call \`${c.id}\`: **${c.title}** (${c.status}, turns=${c.turnCount}, updated=${c.updatedAt})`);
        if (c.brief && (c.brief.title || c.brief.goal)) {
          lines.push(`  - Brief: ${c.brief.title || ""} — ${trimStr(c.brief.goal || "", 180)}`);
        }
        for (const t of c.turns || []) {
          lines.push(`  - ${t.role === "assistant" ? "Assistant" : "User"}: ${t.text}`);
        }
      }
    }
    if (snap.pocketCall.memories.length > 0) {
      lines.push("- **Active Call Memories:**");
      for (const m of snap.pocketCall.memories.slice(0, 10)) {
        lines.push(`  - (${m.kind}, imp=${m.importance}) ${m.content}`);
      }
    }
    if (snap.pocketCall.workloads.length > 0) {
      lines.push("- **Recent Workloads (`calls.db`):**");
      for (const w of snap.pocketCall.workloads.slice(0, 10)) {
        const tail = w.resultSummary || w.error || w.progressNote || "";
        lines.push(
          `  - [${w.status}] (${w.kind}) **${w.title}** (${w.createdAt})${tail ? ` — ${tail}` : ""}`
        );
      }
    }
  }
  lines.push("");

  lines.push("## 3. Recent AGY Sessions (Pocket Call Workers & Other Surfaces)");
  if (!snap.agySessions.available) {
    lines.push(`- Unavailable: ${snap.agySessions.note || "unknown error"}`);
  } else {
    if (snap.agySessions.note) lines.push(`- Note: ${snap.agySessions.note}`);
    lines.push("### Pocket Call AGY Sessions");
    if (snap.agySessions.pocketCallSessions.length === 0) {
      lines.push("- None in window.");
    } else {
      for (const s of snap.agySessions.pocketCallSessions) {
        const st = s.completed ? "completed" : "active/incomplete";
        const kindTag = s.workerKind ? `${s.source}:${s.workerKind}` : s.source;
        lines.push(
          `- **${s.title}** [${kindTag}, ${st}, ${s.updatedAt || s.createdAt}]${s.assistantSummary ? ` — ${s.assistantSummary}` : ""}`
        );
      }
    }
    lines.push("### Other Cluster AGY Sessions");
    if (snap.agySessions.otherSessions.length === 0) {
      lines.push("- None in window.");
    } else {
      for (const s of snap.agySessions.otherSessions) {
        lines.push(
          `- **${s.title}** [${s.source}, msgs=${s.msgCount}, ${s.updatedAt || s.createdAt}]${s.assistantSummary ? ` — ${s.assistantSummary}` : ""}`
        );
      }
    }
  }
  lines.push("");

  lines.push("## 4. Substantive Local AGY CLI Conversations");
  if (!snap.cliConversations.available) {
    lines.push(`- Unavailable: ${snap.cliConversations.note || "unknown error"}`);
  } else if (snap.cliConversations.conversations.length === 0) {
    lines.push(`- None in window (filtered ${snap.cliConversations.filteredWarmCount} short warm voice spawns).`);
  } else {
    lines.push(`- Filtered ${snap.cliConversations.filteredWarmCount} short warm voice-brain spawns.`);
    for (const conv of snap.cliConversations.conversations) {
      const label = conv.title || conv.preview || conv.id;
      lines.push(
        `- **${label}** (steps=${conv.stepCount}, ${conv.status || "IDLE"}, ${conv.lastModified})${conv.workspaces ? ` [${conv.workspaces}]` : ""}`
      );
    }
  }
  lines.push("");

  lines.push("## 5. Active Git Repositories");
  if (!snap.gitRepos.available) {
    lines.push(`- Unavailable: ${snap.gitRepos.note || "unknown error"}`);
  } else if (snap.gitRepos.repos.length === 0) {
    lines.push("- No git repositories found.");
  } else {
    for (const repo of snap.gitRepos.repos) {
      const dirtyLabel = repo.dirtyCount > 0 ? `${repo.dirtyCount} dirty` : "clean";
      lines.push(`- **${repo.name}** (branch \`${repo.branch}\`, ${dirtyLabel})`);
      if (repo.dirtySample && repo.dirtySample.length > 0) {
        lines.push(`  - Dirty: ${repo.dirtySample.join(", ")}`);
      }
      for (const cm of repo.commits) {
        lines.push(`  - \`${cm.hash}\` (${cm.date}${cm.withinWindow ? ", recent" : ""}): ${cm.subject}`);
      }
    }
  }
  lines.push("");

  lines.push("## 6. Cluster Fleet & Guardian Status");
  if (!snap.cluster.available) {
    lines.push(`- Unavailable: ${snap.cluster.note || "unknown error"}`);
  } else {
    const offlineStr = snap.cluster.offlineNodes.length ? snap.cluster.offlineNodes.join(", ") : "none";
    const asleepStr =
      Array.isArray(snap.cluster.asleepEndpoints) && snap.cluster.asleepEndpoints.length
        ? `, asleep endpoints: ${snap.cluster.asleepEndpoints.join(", ")}`
        : "";
    const powerStr = snap.cluster.powerWatts !== null ? `, power=${snap.cluster.powerWatts}W` : "";
    lines.push(
      `- Source: ${snap.cluster.source}${snap.cluster.leader ? ` | Leader: \`${snap.cluster.leader}\`` : ""} | Fleet: ${snap.cluster.onlineNodes}/${snap.cluster.totalNodes} online (offline: ${offlineStr}${asleepStr})${powerStr}`
    );
    lines.push(
      `- Apps: ${snap.cluster.runningApps}/${snap.cluster.totalApps} running | Docker: ${snap.cluster.runningDockerContainers}/${snap.cluster.dockerContainers} | Alerts: ${snap.cluster.alertCount}`
    );
    if (snap.cluster.nodeAlerts.length > 0) {
      for (const na of snap.cluster.nodeAlerts) {
        lines.push(`  - Alert on \`${na.nodeId}\`: ${na.alerts.join("; ")}`);
      }
    }
    if (snap.cluster.guardian) {
      const g = snap.cluster.guardian;
      lines.push(
        `- Guardian: mode=${g.mode}, mood=${g.mood}${g.lastRunAt ? `, lastRun=${g.lastRunAt}` : ""}${g.alertCount ? `, recentAlerts=${g.alertCount}` : ""}${g.headline ? ` — ${g.headline}` : ""}`
      );
    }
    if (snap.cluster.note) {
      lines.push(`- Note: ${snap.cluster.note}`);
    }
  }

  return lines.join("\n").trim() + "\n";
}

function parseCliArgs(argv) {
  const opts = { format: "markdown" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--hours" && argv[i + 1]) {
      opts.hours = Number(argv[++i]);
    } else if (arg === "--format" && argv[i + 1]) {
      opts.format = String(argv[++i]).toLowerCase();
    } else if (arg === "--json") {
      opts.format = "json";
    } else if (arg === "--call-id" && argv[i + 1]) {
      opts.callId = argv[++i];
    } else if (arg === "--call-limit" && argv[i + 1]) {
      opts.callLimit = Number(argv[++i]);
    } else if (arg === "--session-limit" && argv[i + 1]) {
      opts.sessionLimit = Number(argv[++i]);
    } else if (arg === "--commit-limit" && argv[i + 1]) {
      opts.commitLimit = Number(argv[++i]);
    } else if (arg === "--repos-dir" && argv[i + 1]) {
      opts.reposDir = argv[++i];
    } else if (arg === "--no-http") {
      opts.noHttp = true;
    }
  }
  return opts;
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv.slice(2));
  gatherPocketCallContext(opts)
    .then((snap) => {
      if (opts.format === "json") {
        process.stdout.write(JSON.stringify(snap, null, 2) + "\n");
      } else {
        process.stdout.write(formatMarkdown(snap));
      }
    })
    .catch((err) => {
      process.stderr.write(`gather-context failed: ${err && err.message ? err.message : String(err)}\n`);
      process.exit(1);
    });
}

module.exports = {
  gatherPocketCallContext,
  formatMarkdown,
  extractTaskTitleFromPrompt,
  extractSpokenSummary,
  reconcileWorkloadsWithAgy,
};
