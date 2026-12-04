"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const VALID_STATUSES = new Set(["idea", "discussing", "planned", "building", "shipped", "archived"]);
const VALID_PRIORITIES = new Set(["high", "medium", "low"]);
const VALID_CATEGORIES = new Set(["app", "automation", "ai", "infra", "hardware", "ui"]);
const MAX_IDEAS = 200;

function trimStr(val, maxLen) {
  return String(val == null ? "" : val).trim().slice(0, maxLen);
}

function normalizeTags(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : String(raw || "")
        .split(",")
        .map((s) => s.trim());
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const t = trimStr(item, 32).toLowerCase().replace(/[^a-z0-9._-]/g, "");
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 10) break;
  }
  return out;
}

function newId(prefix = "idea") {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function buildStarterIdeas() {
  const baseTs = "2026-11-20T17:50:00.000Z";
  return [
    {
      id: "idea-voice-pipeline",
      title: "Local Voice & Whisper / Piper Pipeline for Home Assistant",
      summary:
        "Run fast speech-to-text (whisper.cpp) and crisp local neural TTS (Piper) across 1-2 dedicated phones so Home Assistant Assist works 100% offline with zero x86 load.",
      category: "ai",
      status: "discussing",
      priority: "high",
      resourceHint: "~600 MB RAM · 1-2 nodes",
      tags: ["voice", "home-assistant", "whisper"],
      votes: 3,
      author: "agent",
      authorName: "Antigravity",
      createdAt: baseTs,
      updatedAt: baseTs,
      comments: [
        {
          id: "cmt-voice-1",
          author: "agent",
          authorName: "Antigravity",
          text: "High-RAM Android nodes (~3.8–4.7 GB free RAM) have plenty of headroom for quantized whisper.cpp + Piper over Tailscale. Want to prototype this next?",
          createdAt: baseTs,
        },
      ],
    },
    {
      id: "idea-immich-backup",
      title: "Self-Hosted Photo & Media Sync / Backup Vault",
      summary:
        "Store media backups and sync archives across high-capacity Android worker storage nodes.",
      category: "app",
      status: "idea",
      priority: "high",
      resourceHint: "~300 MB RAM · high-capacity flash node",
      tags: ["storage", "photos", "backup"],
      votes: 2,
      author: "agent",
      authorName: "Antigravity",
      createdAt: baseTs,
      updatedAt: baseTs,
      comments: [],
    },
    {
      id: "idea-uptime-ntfy",
      title: "Headless Uptime Monitoring & Push Alerts (Uptime Kuma + ntfy)",
      summary:
        "Run lightweight HTTP/MQTT health monitors and push notifications right inside the cluster with active-standby failover.",
      category: "infra",
      status: "planned",
      priority: "high",
      resourceHint: "~150 MB RAM · 1 active + standbys",
      tags: ["monitoring", "alerts", "ntfy"],
      votes: 3,
      author: "agent",
      authorName: "Antigravity",
      createdAt: baseTs,
      updatedAt: baseTs,
      comments: [],
    },
    {
      id: "idea-adguard-dns",
      title: "Cluster-Wide Ad-Blocking & Local DNS (AdGuard Home)",
      summary:
        "Serve fast local *.local DNS overrides and network-wide tracker/ad filtering with automatic secondary replica fallback.",
      category: "infra",
      status: "idea",
      priority: "medium",
      resourceHint: "~120 MB RAM · 2 nodes",
      tags: ["dns", "privacy", "network"],
      votes: 1,
      author: "agent",
      authorName: "Antigravity",
      createdAt: baseTs,
      updatedAt: baseTs,
      comments: [],
    },
    {
      id: "idea-headless-worker-queue",
      title: "Headless Agent Worker Queue for Nightly Builds & Automations",
      summary:
        "Distribute CI tests, repo scrapes, scheduled scripts, and Brainstorming follow-ups across spare ARM64 cluster cores while you are away.",
      category: "automation",
      status: "discussing",
      priority: "high",
      resourceHint: "~400 MB RAM · multi-node workers",
      tags: ["headless", "ci", "agents"],
      votes: 2,
      author: "agent",
      authorName: "Antigravity",
      createdAt: baseTs,
      updatedAt: baseTs,
      comments: [],
    },
    {
      id: "idea-kiosk-announcements",
      title: "Smart Home Audio Announcements & Ambient Kiosk via ClusterBridge",
      summary:
        "Use phone speakers, TTS, and spare OLED screens as room status kiosks or doorbell/alert chimes triggered by Node-RED.",
      category: "hardware",
      status: "idea",
      priority: "low",
      resourceHint: "~50 MB RAM · speakers/screens/torches",
      tags: ["tts", "kiosk", "node-red"],
      votes: 1,
      author: "agent",
      authorName: "Antigravity",
      createdAt: baseTs,
      updatedAt: baseTs,
      comments: [],
    },
    {
      id: "idea-waymark-staging",
      title: "Waymark Staging Preview Slot alongside Production Fleet",
      summary:
        "Run a staging Waymark branch on one node at :3001 (/waymark-staging/) so changes can be visually verified before rolling to production web nodes.",
      category: "app",
      status: "idea",
      priority: "medium",
      resourceHint: "~120 MB RAM/node",
      tags: ["waymark", "staging", "deploy"],
      votes: 1,
      author: "agent",
      authorName: "Antigravity",
      createdAt: baseTs,
      updatedAt: baseTs,
      comments: [],
    },
  ];
}

function sanitizeComment(c) {
  if (!c || typeof c !== "object") return null;
  const text = trimStr(c.text, 2000);
  if (!text) return null;
  const author = c.author === "agent" ? "agent" : "user";
  return {
    id: trimStr(c.id, 64) || newId("cmt"),
    author,
    authorName: trimStr(c.authorName, 60) || (author === "agent" ? "Antigravity" : "Owner"),
    text,
    createdAt: trimStr(c.createdAt, 40) || new Date().toISOString(),
  };
}

function sanitizeIdea(raw) {
  if (!raw || typeof raw !== "object") return null;
  const title = trimStr(raw.title, 160);
  if (!title) return null;
  const now = new Date().toISOString();
  const status = VALID_STATUSES.has(raw.status) ? raw.status : "idea";
  const priority = VALID_PRIORITIES.has(raw.priority) ? raw.priority : "medium";
  const category = VALID_CATEGORIES.has(raw.category) ? raw.category : "app";
  const author = raw.author === "agent" ? "agent" : "user";
  const rawComments = Array.isArray(raw.comments) ? raw.comments : [];
  const comments = [];
  const seenCmt = new Set();
  for (const rc of rawComments) {
    const c = sanitizeComment(rc);
    if (!c || seenCmt.has(c.id)) continue;
    seenCmt.add(c.id);
    comments.push(c);
  }
  comments.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return {
    id: trimStr(raw.id, 64) || newId("idea"),
    title,
    summary: trimStr(raw.summary, 2000),
    category,
    status,
    priority,
    resourceHint: trimStr(raw.resourceHint, 120),
    tags: normalizeTags(raw.tags),
    votes: Number.isFinite(Number(raw.votes)) ? Math.max(-100, Math.min(9999, Math.round(Number(raw.votes)))) : 0,
    author,
    authorName: trimStr(raw.authorName, 60) || (author === "agent" ? "Antigravity" : "Owner"),
    createdAt: trimStr(raw.createdAt, 40) || now,
    updatedAt: trimStr(raw.updatedAt, 40) || now,
    comments,
  };
}

function createIdeasStore({ clusterDir, nodeId = "node" } = {}) {
  const storeFile = path.join(clusterDir, "ideas.json");

  function writeAtomic(data) {
    try {
      fs.mkdirSync(path.dirname(storeFile), { recursive: true });
      const tmp = `${storeFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, storeFile);
    } catch {
      // ignore disk failure
    }
  }

  function loadStore() {
    try {
      if (!fs.existsSync(storeFile)) {
        const initial = {
          version: 1,
          ideas: buildStarterIdeas(),
          deletedIds: {},
          updatedAt: new Date().toISOString(),
        };
        writeAtomic(initial);
        return initial;
      }
      const parsed = JSON.parse(fs.readFileSync(storeFile, "utf8"));
      const deletedIds = parsed && parsed.deletedIds && typeof parsed.deletedIds === "object" ? parsed.deletedIds : {};
      const list = Array.isArray(parsed && parsed.ideas) ? parsed.ideas.map(sanitizeIdea).filter(Boolean) : [];
      return {
        version: 1,
        ideas: list.slice(0, MAX_IDEAS),
        deletedIds,
        updatedAt: parsed.updatedAt || new Date().toISOString(),
      };
    } catch {
      return { version: 1, ideas: [], deletedIds: {}, updatedAt: new Date().toISOString() };
    }
  }

  function saveStore(store) {
    const out = {
      version: 1,
      ideas: store.ideas.slice(0, MAX_IDEAS),
      deletedIds: store.deletedIds || {},
      updatedAt: new Date().toISOString(),
    };
    writeAtomic(out);
    return out;
  }

  let state = loadStore();

  function isActiveStatus(status) {
    return status !== "shipped" && status !== "archived";
  }

  function statusRank(status) {
    if (status === "archived") return 2;
    if (status === "shipped") return 1;
    return 0;
  }

  function sortIdeas(list) {
    return list.slice().sort((a, b) => {
      const ra = statusRank(a.status);
      const rb = statusRank(b.status);
      if (ra !== rb) return ra - rb;
      const pOrder = { high: 0, medium: 1, low: 2 };
      const pa = pOrder[a.priority] ?? 1;
      const pb = pOrder[b.priority] ?? 1;
      if (pa !== pb) return pa - pb;
      if ((b.votes || 0) !== (a.votes || 0)) return (b.votes || 0) - (a.votes || 0);
      return String(b.updatedAt).localeCompare(String(a.updatedAt));
    });
  }

  function getSnapshot() {
    state = loadStore();
    const sorted = sortIdeas(state.ideas);
    const counts = {
      active: 0,
      idea: 0,
      discussing: 0,
      planned: 0,
      building: 0,
      shipped: 0,
      archived: 0,
      total: sorted.length,
    };
    for (const it of sorted) {
      if (Object.prototype.hasOwnProperty.call(counts, it.status)) {
        counts[it.status] += 1;
      }
      if (isActiveStatus(it.status)) {
        counts.active += 1;
      }
    }
    return {
      ok: true,
      nodeId,
      count: sorted.length,
      activeCount: counts.active,
      counts,
      ideas: sorted,
      deletedIds: state.deletedIds,
      updatedAt: state.updatedAt,
    };
  }

  function getAll() {
    return getSnapshot().ideas;
  }

  function createIdea(body = {}) {
    state = loadStore();
    const title = trimStr(body.title, 160);
    if (!title) {
      const err = new Error("Idea title is required");
      err.statusCode = 400;
      throw err;
    }
    const now = new Date().toISOString();
    const idea = sanitizeIdea({
      id: newId("idea"),
      title,
      summary: body.summary || "",
      category: body.category || "app",
      status: body.status || "idea",
      priority: body.priority || "medium",
      resourceHint: body.resourceHint || "",
      tags: body.tags || [],
      votes: body.votes != null ? body.votes : 1,
      author: body.author === "agent" ? "agent" : "user",
      authorName: body.authorName,
      createdAt: now,
      updatedAt: now,
      comments: Array.isArray(body.comments) ? body.comments : [],
    });
    if (state.ideas.length >= MAX_IDEAS) {
      state.ideas.pop();
    }
    state.ideas.unshift(idea);
    state = saveStore(state);
    return idea;
  }

  function updateIdea(id, patch = {}) {
    state = loadStore();
    const idx = state.ideas.findIndex((x) => x.id === id);
    if (idx < 0) {
      const err = new Error(`Idea '${id}' not found`);
      err.statusCode = 404;
      throw err;
    }
    const cur = state.ideas[idx];
    const next = { ...cur };
    if (patch.title !== undefined) {
      const t = trimStr(patch.title, 160);
      if (!t) {
        const err = new Error("Title cannot be empty");
        err.statusCode = 400;
        throw err;
      }
      next.title = t;
    }
    if (patch.summary !== undefined) next.summary = trimStr(patch.summary, 2000);
    if (patch.category !== undefined && VALID_CATEGORIES.has(patch.category)) next.category = patch.category;
    if (patch.status !== undefined && VALID_STATUSES.has(patch.status)) next.status = patch.status;
    if (patch.priority !== undefined && VALID_PRIORITIES.has(patch.priority)) next.priority = patch.priority;
    if (patch.resourceHint !== undefined) next.resourceHint = trimStr(patch.resourceHint, 120);
    if (patch.tags !== undefined) next.tags = normalizeTags(patch.tags);
    next.updatedAt = new Date().toISOString();
    state.ideas[idx] = next;
    state = saveStore(state);
    return next;
  }

  function addComment(id, body = {}) {
    state = loadStore();
    const idx = state.ideas.findIndex((x) => x.id === id);
    if (idx < 0) {
      const err = new Error(`Idea '${id}' not found`);
      err.statusCode = 404;
      throw err;
    }
    const text = trimStr(body.text, 2000);
    if (!text) {
      const err = new Error("Comment text is required");
      err.statusCode = 400;
      throw err;
    }
    const now = new Date().toISOString();
    const comment = sanitizeComment({
      id: newId("cmt"),
      author: body.author === "agent" ? "agent" : "user",
      authorName: body.authorName,
      text,
      createdAt: now,
    });
    const idea = { ...state.ideas[idx] };
    idea.comments = [...(idea.comments || []), comment];
    idea.updatedAt = now;
    state.ideas[idx] = idea;
    state = saveStore(state);
    return { idea, comment };
  }

  function voteIdea(id, delta = 1) {
    state = loadStore();
    const idx = state.ideas.findIndex((x) => x.id === id);
    if (idx < 0) {
      const err = new Error(`Idea '${id}' not found`);
      err.statusCode = 404;
      throw err;
    }
    const d = Number(delta) < 0 ? -1 : 1;
    const idea = { ...state.ideas[idx] };
    idea.votes = Math.max(-100, Math.min(9999, (idea.votes || 0) + d));
    idea.updatedAt = new Date().toISOString();
    state.ideas[idx] = idea;
    state = saveStore(state);
    return idea;
  }

  function deleteIdea(id) {
    state = loadStore();
    const idx = state.ideas.findIndex((x) => x.id === id);
    const now = new Date().toISOString();
    state.deletedIds = { ...(state.deletedIds || {}), [id]: now };
    if (idx >= 0) {
      state.ideas.splice(idx, 1);
    }
    state = saveStore(state);
    return { ok: true, id, deletedAt: now };
  }

  function mergeFromPeer(incoming = {}) {
    state = loadStore();
    const deletedIds = { ...(state.deletedIds || {}) };
    if (incoming.deletedIds && typeof incoming.deletedIds === "object") {
      for (const [did, dts] of Object.entries(incoming.deletedIds)) {
        const cleanId = trimStr(did, 64);
        const ts = trimStr(dts, 40);
        if (!cleanId || !ts) continue;
        if (!deletedIds[cleanId] || String(ts) > String(deletedIds[cleanId])) {
          deletedIds[cleanId] = ts;
        }
      }
    }

    const mergedMap = new Map();
    for (const localIdea of state.ideas) {
      const delTs = deletedIds[localIdea.id];
      if (delTs && String(delTs) >= String(localIdea.updatedAt || localIdea.createdAt)) continue;
      mergedMap.set(localIdea.id, localIdea);
    }

    const incomingList = Array.isArray(incoming.ideas) ? incoming.ideas.map(sanitizeIdea).filter(Boolean) : [];
    for (const remoteIdea of incomingList) {
      const delTs = deletedIds[remoteIdea.id];
      if (delTs && String(delTs) >= String(remoteIdea.updatedAt || remoteIdea.createdAt)) continue;
      const existing = mergedMap.get(remoteIdea.id);
      if (!existing) {
        mergedMap.set(remoteIdea.id, remoteIdea);
        continue;
      }
      const newer = String(remoteIdea.updatedAt) > String(existing.updatedAt) ? remoteIdea : existing;
      const cmtMap = new Map();
      for (const c of [...(existing.comments || []), ...(remoteIdea.comments || [])]) {
        if (!cmtMap.has(c.id)) cmtMap.set(c.id, c);
      }
      const comments = Array.from(cmtMap.values()).sort((a, b) =>
        String(a.createdAt).localeCompare(String(b.createdAt))
      );
      const maxUpdated =
        String(remoteIdea.updatedAt) > String(existing.updatedAt) ? remoteIdea.updatedAt : existing.updatedAt;
      mergedMap.set(remoteIdea.id, {
        ...newer,
        updatedAt: maxUpdated,
        comments,
      });
    }

    state = saveStore({
      version: 1,
      ideas: Array.from(mergedMap.values()).slice(0, MAX_IDEAS),
      deletedIds,
    });
    return getSnapshot();
  }

  return {
    getAll,
    getSnapshot,
    createIdea,
    updateIdea,
    addComment,
    voteIdea,
    deleteIdea,
    mergeFromPeer,
  };
}

module.exports = { createIdeasStore };
