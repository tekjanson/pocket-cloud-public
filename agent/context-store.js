"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadShared } = require("./shared-loader");
const { createThreadRecord, makeId, normalizePrivacyLevel } = loadShared("context-router");

const MAX_THREADS = 80;
const MAX_RECENT_TURNS = 12;
const MAX_LINKED_WORKLOADS = 25;
const MAX_ROLLING_SUMMARY_CHARS = 1200;

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function appendToRollingSummary(prevSummary, role, text, surface) {
  const cleanText = String(text || "").replace(/\s+/g, " ").trim();
  if (!cleanText) return String(prevSummary || "").slice(0, MAX_ROLLING_SUMMARY_CHARS);
  const label = role === "assistant" ? "A" : "U";
  const surfTag = surface ? `[${surface}]` : "";
  const snippet = cleanText.length > 180 ? `${cleanText.slice(0, 177)}...` : cleanText;
  const line = `${label}${surfTag}: ${snippet}`;
  const combined = prevSummary ? `${prevSummary}\n${line}` : line;
  if (combined.length <= MAX_ROLLING_SUMMARY_CHARS) return combined;
  return combined.slice(combined.length - MAX_ROLLING_SUMMARY_CHARS).replace(/^[^\n]*\n?/, "").trim();
}

function createContextStore({ clusterDir, agyCore = null, onThreadChange = null, log = console.log } = {}) {
  const resolvedDir = clusterDir || path.join(os.homedir(), ".cluster");
  const threadsFile = path.join(resolvedDir, "ai-threads.json");

  let syncGuard = false;
  let state = loadState();

  function loadState() {
    const raw = readJsonSafe(threadsFile, {});
    const threads = Array.isArray(raw && raw.threads)
      ? raw.threads.filter((t) => t && typeof t === "object" && t.threadId).slice(0, MAX_THREADS)
      : [];
    const activeThreadId =
      raw && typeof raw.activeThreadId === "string" && threads.some((t) => t.threadId === raw.activeThreadId)
        ? raw.activeThreadId
        : null;
    return { activeThreadId, threads };
  }

  function saveState() {
    try {
      state.threads = state.threads.slice(0, MAX_THREADS);
      writeJsonAtomic(threadsFile, {
        activeThreadId: state.activeThreadId || null,
        threads: state.threads,
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      log(`[context-store] failed saving ai-threads.json: ${err.message}`);
    }
  }

  function notifyChange(reason, thread) {
    if (typeof onThreadChange === "function") {
      try {
        onThreadChange(reason, thread || null, getActiveThread());
      } catch {}
    }
  }

  function cloneThread(t) {
    return t ? JSON.parse(JSON.stringify(t)) : null;
  }

  function listThreads({ limit = 50, status = null } = {}) {
    let list = state.threads;
    if (status) {
      list = list.filter((t) => t.status === status);
    }
    return list
      .slice()
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
      .slice(0, Math.max(1, Number(limit) || 50))
      .map(cloneThread);
  }

  function getThread(threadId) {
    if (!threadId) return null;
    const found = state.threads.find((t) => t.threadId === String(threadId).trim());
    return found ? cloneThread(found) : null;
  }

  function findMutable(threadId) {
    if (!threadId) return null;
    return state.threads.find((t) => t.threadId === String(threadId).trim()) || null;
  }

  function findBySurfaceBinding(surface, surfaceSessionId) {
    if (!surface || !surfaceSessionId) return null;
    const key = `${String(surface).trim()}:${String(surfaceSessionId).trim()}`;
    const found = state.threads.find((t) => t.surfaceBindings && t.surfaceBindings[key]);
    return found ? cloneThread(found) : null;
  }

  function findBySessionId(sessionId) {
    if (!sessionId) return null;
    const sid = String(sessionId).trim();
    const found = state.threads.find(
      (t) =>
        t.primaryAgySessionId === sid ||
        t.agyConversationId === sid ||
        (Array.isArray(t.linkedWorkloads) && t.linkedWorkloads.some((w) => w && w.agySessionId === sid))
    );
    return found ? cloneThread(found) : null;
  }

  function createThread(opts = {}) {
    const record = createThreadRecord(opts);
    state.threads.unshift(record);
    if (state.threads.length > MAX_THREADS) {
      state.threads = state.threads.slice(0, MAX_THREADS);
    }
    if (opts.setActive) {
      state.activeThreadId = record.threadId;
      if (agyCore && record.primaryAgySessionId && !syncGuard) {
        syncGuard = true;
        try { agyCore.setDefaultSession(record.primaryAgySessionId); } catch {} finally { syncGuard = false; }
      }
    }
    saveState();
    notifyChange("created", record);
    return cloneThread(record);
  }

  function patchThread(threadId, patch = {}) {
    const t = findMutable(threadId);
    if (!t) return null;
    const now = new Date().toISOString();
    if (typeof patch.title === "string" && patch.title.trim()) {
      t.title = patch.title.trim().slice(0, 120);
    }
    if (typeof patch.workspace === "string" && patch.workspace.trim()) {
      t.workspace = patch.workspace.trim();
    }
    if (["active", "archived", "completed"].includes(patch.status)) {
      t.status = patch.status;
    }
    if (patch.primaryAgySessionId !== undefined) {
      t.primaryAgySessionId = patch.primaryAgySessionId ? String(patch.primaryAgySessionId).trim() : null;
    }
    if (patch.agyConversationId !== undefined) {
      t.agyConversationId = patch.agyConversationId ? String(patch.agyConversationId).trim() : null;
    }
    if (patch.privacyMax) {
      t.privacyMax = normalizePrivacyLevel(patch.privacyMax, t.privacyMax || "private");
    }
    if (typeof patch.rollingSummary === "string") {
      t.rollingSummary = patch.rollingSummary.slice(0, MAX_ROLLING_SUMMARY_CHARS);
    }
    if (patch.brief && typeof patch.brief === "object") {
      t.brief = {
        ...t.brief,
        ...patch.brief,
        constraints: Array.isArray(patch.brief.constraints)
          ? patch.brief.constraints.map((c) => String(c || "").trim()).filter(Boolean)
          : t.brief.constraints,
        acceptance: Array.isArray(patch.brief.acceptance)
          ? patch.brief.acceptance.map((a) => String(a || "").trim()).filter(Boolean)
          : t.brief.acceptance,
      };
    }
    if (patch.activeSurface && typeof patch.activeSurface === "object") {
      t.activeSurface = {
        ...t.activeSurface,
        ...patch.activeSurface,
        lastSeenAt: patch.activeSurface.lastSeenAt || now,
      };
    }
    if (patch.surfaceBindings && typeof patch.surfaceBindings === "object") {
      t.surfaceBindings = { ...t.surfaceBindings, ...patch.surfaceBindings };
    }
    if (patch.contextWatermarks && typeof patch.contextWatermarks === "object") {
      t.contextWatermarks = {
        ...t.contextWatermarks,
        ...patch.contextWatermarks,
        surfacePolicyBySession: {
          ...(t.contextWatermarks.surfacePolicyBySession || {}),
          ...(patch.contextWatermarks.surfacePolicyBySession || {}),
        },
        metaSentBySession: {
          ...(t.contextWatermarks.metaSentBySession || {}),
          ...(patch.contextWatermarks.metaSentBySession || {}),
        },
      };
    }
    t.updatedAt = now;
    saveState();
    notifyChange("patched", t);
    return cloneThread(t);
  }

  function deleteThread(threadId) {
    const id = String(threadId || "").trim();
    const before = state.threads.length;
    state.threads = state.threads.filter((t) => t.threadId !== id);
    if (state.threads.length === before) return false;
    if (state.activeThreadId === id) {
      state.activeThreadId = state.threads[0] ? state.threads[0].threadId : null;
    }
    saveState();
    notifyChange("deleted", null);
    return true;
  }

  function bindSurface(threadId, surface, surfaceSessionId, activeSurfaceMeta = {}) {
    const t = findMutable(threadId);
    if (!t) return null;
    const now = new Date().toISOString();
    const cleanSurf = String(surface || "web-agy").trim();
    const cleanSess = surfaceSessionId ? String(surfaceSessionId).trim() : null;
    if (cleanSurf && cleanSess) {
      t.surfaceBindings[`${cleanSurf}:${cleanSess}`] = true;
    }
    t.activeSurface = {
      surface: cleanSurf,
      deviceId: activeSurfaceMeta.deviceId || (t.activeSurface && t.activeSurface.deviceId) || "default",
      roomId: activeSurfaceMeta.roomId !== undefined ? activeSurfaceMeta.roomId : t.activeSurface ? t.activeSurface.roomId : null,
      surfaceSessionId: cleanSess || (t.activeSurface && t.activeSurface.surfaceSessionId) || null,
      lastSeenAt: now,
    };
    t.updatedAt = now;
    saveState();
    return cloneThread(t);
  }

  function appendTurn(threadId, turn = {}) {
    const t = findMutable(threadId);
    if (!t) return null;
    const now = new Date().toISOString();
    const entry = {
      id: turn.id || makeId("trn"),
      role: turn.role === "assistant" ? "assistant" : "user",
      text: String(turn.text || "").trim(),
      surface: turn.surface || (t.activeSurface && t.activeSurface.surface) || "web-agy",
      deviceId: turn.deviceId || (t.activeSurface && t.activeSurface.deviceId) || "default",
      model: turn.model || "",
      agySessionId: turn.agySessionId || t.primaryAgySessionId || null,
      createdAt: turn.createdAt || now,
    };
    if (!entry.text) return cloneThread(t);

    t.recentTurns.push(entry);
    if (t.recentTurns.length > MAX_RECENT_TURNS) {
      t.recentTurns = t.recentTurns.slice(-MAX_RECENT_TURNS);
    }
    t.rollingSummary = appendToRollingSummary(t.rollingSummary, entry.role, entry.text, entry.surface);
    t.updatedAt = now;
    saveState();
    return cloneThread(t);
  }

  function upsertWorkload(threadId, wl = {}) {
    const t = findMutable(threadId);
    if (!t || !wl || !wl.id) return null;
    const idx = t.linkedWorkloads.findIndex((w) => w && w.id === wl.id);
    const record = {
      id: String(wl.id),
      title: String(wl.title || wl.id).slice(0, 120),
      kind: String(wl.kind || "implement"),
      status: String(wl.status || "running"),
      agySessionId: wl.agySessionId || null,
      agyRunId: wl.agyRunId || null,
      resultSummary: String(wl.resultSummary || "").slice(0, 600),
      updatedAt: new Date().toISOString(),
    };
    if (idx >= 0) {
      t.linkedWorkloads[idx] = { ...t.linkedWorkloads[idx], ...record };
    } else {
      t.linkedWorkloads.push(record);
      if (t.linkedWorkloads.length > MAX_LINKED_WORKLOADS) {
        t.linkedWorkloads = t.linkedWorkloads.slice(-MAX_LINKED_WORKLOADS);
      }
    }
    t.updatedAt = new Date().toISOString();
    saveState();
    return cloneThread(t);
  }

  function updateWatermarks(threadId, patch = {}) {
    return patchThread(threadId, { contextWatermarks: patch });
  }

  function getActiveThreadId() {
    if (!state.activeThreadId) return null;
    return state.threads.some((t) => t.threadId === state.activeThreadId) ? state.activeThreadId : null;
  }

  function getActiveThread() {
    const id = getActiveThreadId();
    return id ? getThread(id) : null;
  }

  function setActiveThread(threadId, { syncAgyDefault = true } = {}) {
    if (!threadId) {
      state.activeThreadId = null;
      saveState();
      if (syncAgyDefault && agyCore && !syncGuard) {
        syncGuard = true;
        try { agyCore.setDefaultSession(null); } catch {} finally { syncGuard = false; }
      }
      notifyChange("active_cleared", null);
      return { ok: true, activeThreadId: null, thread: null };
    }

    const t = findMutable(threadId);
    if (!t) return { ok: false, notFound: true };
    state.activeThreadId = t.threadId;
    t.updatedAt = new Date().toISOString();
    saveState();
    if (syncAgyDefault && agyCore && t.primaryAgySessionId && !syncGuard) {
      syncGuard = true;
      try {
        agyCore.setDefaultSession(t.primaryAgySessionId);
      } catch {} finally {
        syncGuard = false;
      }
    }
    notifyChange("active_changed", t);
    return { ok: true, activeThreadId: t.threadId, thread: cloneThread(t) };
  }

  function syncFromAgyDefaultSession(sessionId) {
    if (syncGuard) return null;
    if (!sessionId) {
      return setActiveThread(null, { syncAgyDefault: false });
    }
    const existing = findBySessionId(sessionId);
    if (existing) {
      return setActiveThread(existing.threadId, { syncAgyDefault: false });
    }
    const sess = agyCore && typeof agyCore.getSession === "function" ? agyCore.getSession(sessionId) : null;
    if (!sess) return null;
    const created = createThread({
      title: sess.title || "AGY Session",
      workspace: sess.workspaceName || sess.workspace || null,
      primaryAgySessionId: sess.id,
      agyConversationId: sess.conversationId || null,
      surface: sess.source || "web-agy",
      setActive: false,
    });
    return setActiveThread(created.threadId, { syncAgyDefault: false });
  }

  return {
    threadsFile,
    listThreads,
    getThread,
    findBySurfaceBinding,
    findBySessionId,
    createThread,
    patchThread,
    deleteThread,
    bindSurface,
    appendTurn,
    upsertWorkload,
    updateWatermarks,
    getActiveThreadId,
    getActiveThread,
    setActiveThread,
    syncFromAgyDefaultSession,
  };
}

module.exports = {
  createContextStore,
};
