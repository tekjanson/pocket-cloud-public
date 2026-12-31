"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { schemaRegistry, slugify } = require("./schema");
const { collectIdentities } = require("./identities");
const { createDiscourseStore } = require("./discourse-store");
const { createCodeStore } = require("./code-store");
const { getExcludedContextDocIds } = require("./waymark-context-sync");

let sqliteMod = null;
try {
  // Concatenate prefix so Node v16 static checks do not fail on node:sqlite
  sqliteMod = require("node:" + "sqlite");
} catch {
  sqliteMod = null;
}

function createCollectorRegistry() {
  const collectors = new Map();

  function registerCollector(id, handler, meta = {}) {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("registerCollector requires a non-empty id");
    if (typeof handler !== "function") throw new Error("registerCollector requires a handler function");
    collectors.set(cleanId, {
      id: cleanId,
      namespace: String(meta.namespace || "custom").trim(),
      description: String(meta.description || "").trim(),
      builtin: Boolean(meta.builtin),
      handler,
    });
    return { id: cleanId, namespace: String(meta.namespace || "custom").trim() };
  }

  function unregisterCollector(id) {
    return collectors.delete(String(id || "").trim());
  }

  function listCollectors() {
    return Array.from(collectors.values()).map(({ id, namespace, description, builtin }) => ({
      id,
      namespace,
      description,
      builtin,
    }));
  }

  async function runCollectors(store, ctx = {}) {
    const results = {};
    for (const entry of collectors.values()) {
      if (Array.isArray(ctx.only) && ctx.only.length && !ctx.only.includes(entry.id)) continue;
      if (Array.isArray(ctx.skip) && ctx.skip.includes(entry.id)) continue;
      try {
        const res = await entry.handler(store, ctx);
        results[entry.id] = res && typeof res === "object" ? res : { ok: true };
      } catch (err) {
        results[entry.id] = { ok: false, error: err && err.message ? err.message : String(err) };
      }
    }
    return results;
  }

  return {
    registerCollector,
    unregisterCollector,
    listCollectors,
    runCollectors,
  };
}

const collectorRegistry = createCollectorRegistry();

collectorRegistry.registerCollector(
  "riddles-diary",
  (store, ctx = {}) => {
    const dbPath =
      ctx.riddlesDiaryDbPath ||
      path.join(os.homedir(), ".cluster", "data", "riddles-diary", "diary.db");
    if (!sqliteMod || typeof sqliteMod.DatabaseSync !== "function" || !fs.existsSync(dbPath)) {
      return { ok: false, skipped: true, reason: "diary.db unavailable" };
    }

    schemaRegistry.registerNodeType("notebook", {
      namespace: "memory",
      privacyScope: "private",
      uri: "schema:CreativeWork",
      description: "Riddle's Diary e-ink notebook",
    });

    let db;
    try {
      db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    } catch {
      db = new sqliteMod.DatabaseSync(dbPath);
    }

    let notebookCount = 0;
    let memoryCount = 0;
    const appExists = Boolean(store.getNode("app:riddles-diary"));

    try {
      const notebooks = db
        .prepare("SELECT id, title, kind, surface_key, rolling_summary, updated_at, created_at FROM notebooks ORDER BY updated_at DESC LIMIT 30")
        .all();
      for (const nb of notebooks) {
        const nbNodeId = `notebook:${slugify(nb.id) || nb.id}`;
        store.upsertNode({
          id: nbNodeId,
          type: "notebook",
          label: nb.title || nb.id,
          aliases: [nb.id],
          tags: ["riddles-diary", nb.kind || "diary"].filter(Boolean),
          namespace: "memory",
          privacyScope: "private",
          source: "riddles-diary",
          observedAt: nb.updated_at || nb.created_at || null,
          attrs: {
            notebookId: nb.id,
            kind: nb.kind || "diary",
            surfaceKey: nb.surface_key || null,
            summary: nb.rolling_summary ? String(nb.rolling_summary).slice(0, 400) : null,
          },
        });
        notebookCount += 1;
        if (appExists) {
          store.upsertEdge({
            from: nbNodeId,
            to: "app:riddles-diary",
            type: "STORED_IN",
            namespace: "memory",
            privacyScope: "private",
            source: "riddles-diary",
          });
        }
      }

      const memories = db
        .prepare("SELECT id, scope, notebook_id, kind, content, importance, updated_at, created_at FROM memories WHERE archived = 0 ORDER BY updated_at DESC LIMIT 100")
        .all();
      for (const m of memories) {
        const memNodeId = `memory:diary_${slugify(m.id) || m.id}`;
        const rawContent = String(m.content || "").trim();
        const label = rawContent ? rawContent.slice(0, 64) : m.id;
        store.upsertNode({
          id: memNodeId,
          type: "memory",
          label,
          aliases: [m.id],
          tags: ["riddles-diary", m.kind || "note", m.scope || "notebook"].filter(Boolean),
          namespace: "memory",
          privacyScope: "private",
          source: "riddles-diary",
          confidence: m.importance ? Math.min(1, 0.6 + Number(m.importance) * 0.1) : 0.75,
          observedAt: m.updated_at || m.created_at || null,
          attrs: {
            category: `Diary (${m.kind || "memory"})`,
            content: rawContent.slice(0, 600),
            importance: m.importance || 1,
            notebookId: m.notebook_id || null,
            source: "riddles-diary",
          },
        });
        memoryCount += 1;
        if (m.notebook_id) {
          const nbNodeId = `notebook:${slugify(m.notebook_id) || m.notebook_id}`;
          if (store.getNode(nbNodeId)) {
            store.upsertEdge({
              from: memNodeId,
              to: nbNodeId,
              type: "STORED_IN",
              namespace: "memory",
              privacyScope: "private",
              source: "riddles-diary",
            });
          }
        } else if (appExists) {
          store.upsertEdge({
            from: memNodeId,
            to: "app:riddles-diary",
            type: "STORED_IN",
            namespace: "memory",
            privacyScope: "private",
            source: "riddles-diary",
          });
        }
      }
    } finally {
      try { db.close(); } catch {}
    }

    return { ok: true, notebookCount, memoryCount };
  },
  {
    namespace: "memory",
    description: "Ingests Riddle's Diary SQLite notebooks and non-archived memories",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "even-caster-palace",
  (store, ctx = {}) => {
    const palacePath =
      ctx.evenCasterPalacePath ||
      path.join(os.homedir(), ".cluster", "even-caster", "palace.json");
    if (!fs.existsSync(palacePath)) {
      return { ok: false, skipped: true, reason: "palace.json unavailable" };
    }
    const parsed = JSON.parse(fs.readFileSync(palacePath, "utf8"));
    const items = Array.isArray(parsed && parsed.memories) ? parsed.memories.slice(0, 100) : [];
    const appExists = Boolean(store.getNode("app:even-caster"));
    let memoryCount = 0;

    for (const m of items) {
      if (!m || !m.id) continue;
      const memNodeId = `memory:palace_${slugify(m.id) || m.id}`;
      store.upsertNode({
        id: memNodeId,
        type: "memory",
        label: String(m.title || m.id).slice(0, 80),
        aliases: [m.id],
        tags: ["even-caster", "mental-palace", m.category || "memory"].filter(Boolean),
        namespace: "memory",
        privacyScope: "private",
        source: m.source || "even-caster-palace",
        observedAt: m.updated || parsed.updatedAt || null,
        attrs: {
          category: m.category || "Mental Palace",
          content: m.content ? String(m.content).slice(0, 600) : "",
          status: m.status || "Active",
          source: m.source || "even-caster-palace",
        },
      });
      memoryCount += 1;
      if (appExists) {
        store.upsertEdge({
          from: memNodeId,
          to: "app:even-caster",
          type: "STORED_IN",
          namespace: "memory",
          privacyScope: "private",
          source: "even-caster-palace",
        });
      }
    }

    return { ok: true, memoryCount };
  },
  {
    namespace: "memory",
    description: "Ingests Even Caster Mental Palace distilled memories",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "pocket-call",
  (store, ctx = {}) => {
    const dbPath =
      ctx.pocketCallDbPath ||
      path.join(os.homedir(), ".cluster", "data", "pocket-call", "calls.db");
    if (!sqliteMod || typeof sqliteMod.DatabaseSync !== "function" || !fs.existsSync(dbPath)) {
      return { ok: false, skipped: true, reason: "calls.db unavailable" };
    }

    schemaRegistry.registerNodeType("call_session", {
      namespace: "memory",
      privacyScope: "private",
      uri: "schema:Conversation",
      description: "Pocket Call real-time voice conversation session",
    });

    let db;
    try {
      db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    } catch {
      db = new sqliteMod.DatabaseSync(dbPath);
    }

    let sessionCount = 0;
    let memoryCount = 0;
    let workloadCount = 0;
    const appExists = Boolean(store.getNode("app:pocket-call"));

    try {
      const sessions = db
        .prepare("SELECT id, title, status, voice, brain_mode, brief_json, summary, turn_count, started_at, updated_at FROM call_sessions ORDER BY updated_at DESC LIMIT 40")
        .all();
      for (const sess of sessions) {
        const sessNodeId = `call_session:${slugify(sess.id) || sess.id}`;
        let brief = null;
        try {
          brief = sess.brief_json ? JSON.parse(sess.brief_json) : null;
        } catch {}
        store.upsertNode({
          id: sessNodeId,
          type: "call_session",
          label: sess.title || sess.id,
          aliases: [sess.id],
          tags: ["pocket-call", sess.status || "active", sess.brain_mode || "gemini"].filter(Boolean),
          namespace: "memory",
          privacyScope: "private",
          source: "pocket-call",
          observedAt: sess.updated_at || sess.started_at || null,
          attrs: {
            callId: sess.id,
            status: sess.status || "active",
            voice: sess.voice || null,
            brainMode: sess.brain_mode || "gemini",
            turnCount: sess.turn_count || 0,
            brief,
            summary: sess.summary ? String(sess.summary).slice(0, 500) : null,
          },
        });
        sessionCount += 1;
        if (appExists) {
          store.upsertEdge({
            from: sessNodeId,
            to: "app:pocket-call",
            type: "STORED_IN",
            namespace: "memory",
            privacyScope: "private",
            source: "pocket-call",
          });
        }
      }

      const memories = db
        .prepare("SELECT id, call_id, kind, content, importance, updated_at, created_at FROM memories WHERE archived = 0 ORDER BY updated_at DESC LIMIT 120")
        .all();
      for (const m of memories) {
        const memNodeId = `memory:call_${slugify(m.id) || m.id}`;
        const rawContent = String(m.content || "").trim();
        const label = rawContent ? rawContent.slice(0, 72) : m.id;
        store.upsertNode({
          id: memNodeId,
          type: "memory",
          label,
          aliases: [m.id],
          tags: ["pocket-call", m.kind || "note"].filter(Boolean),
          namespace: "memory",
          privacyScope: "private",
          source: "pocket-call",
          confidence: m.importance ? Math.min(1, 0.6 + Number(m.importance) * 0.1) : 0.78,
          observedAt: m.updated_at || m.created_at || null,
          attrs: {
            category: `Pocket Call (${m.kind || "memory"})`,
            content: rawContent.slice(0, 600),
            importance: m.importance || 1,
            callId: m.call_id || null,
            source: "pocket-call",
          },
        });
        memoryCount += 1;
        const sessNodeId = m.call_id ? `call_session:${slugify(m.call_id) || m.call_id}` : "";
        if (sessNodeId && store.getNode(sessNodeId)) {
          store.upsertEdge({
            from: memNodeId,
            to: sessNodeId,
            type: "STORED_IN",
            namespace: "memory",
            privacyScope: "private",
            source: "pocket-call",
          });
        } else if (appExists) {
          store.upsertEdge({
            from: memNodeId,
            to: "app:pocket-call",
            type: "STORED_IN",
            namespace: "memory",
            privacyScope: "private",
            source: "pocket-call",
          });
        }
      }

      const workloads = db
        .prepare("SELECT id, call_id, title, kind, status, bypass_reason, workspace, result_summary, updated_at, created_at FROM workloads ORDER BY updated_at DESC LIMIT 60")
        .all();
      for (const wl of workloads) {
        const wlNodeId = `memory:call_wl_${slugify(wl.id) || wl.id}`;
        store.upsertNode({
          id: wlNodeId,
          type: "memory",
          label: String(wl.title || wl.id).slice(0, 80),
          aliases: [wl.id],
          tags: ["pocket-call", "workload", wl.kind || "implement", wl.status || "pending_approval"].filter(Boolean),
          namespace: "memory",
          privacyScope: "private",
          source: "pocket-call",
          observedAt: wl.updated_at || wl.created_at || null,
          attrs: {
            category: `Call Workload (${wl.kind || "implement"})`,
            status: wl.status || "pending_approval",
            bypassReason: wl.bypass_reason || null,
            workspace: wl.workspace || null,
            content: wl.result_summary ? String(wl.result_summary).slice(0, 600) : wl.title,
            callId: wl.call_id || null,
            source: "pocket-call",
          },
        });
        workloadCount += 1;
        const sessNodeId = wl.call_id ? `call_session:${slugify(wl.call_id) || wl.call_id}` : "";
        if (sessNodeId && store.getNode(sessNodeId)) {
          store.upsertEdge({
            from: wlNodeId,
            to: sessNodeId,
            type: "STORED_IN",
            namespace: "memory",
            privacyScope: "private",
            source: "pocket-call",
          });
        } else if (appExists) {
          store.upsertEdge({
            from: wlNodeId,
            to: "app:pocket-call",
            type: "STORED_IN",
            namespace: "memory",
            privacyScope: "private",
            source: "pocket-call",
          });
        }
      }
    } finally {
      try { db.close(); } catch {}
    }

    return { ok: true, sessionCount, memoryCount, workloadCount };
  },
  {
    namespace: "memory",
    description: "Ingests Pocket Call voice sessions, memories, and engineering workloads",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "ai-threads",
  (store, ctx = {}) => {
    const clusterDir = ctx.clusterDir || path.join(os.homedir(), ".cluster");
    const threadsPath = ctx.threadsPath || path.join(clusterDir, "ai-threads.json");
    if (!fs.existsSync(threadsPath)) {
      return { ok: false, skipped: true, reason: "ai-threads.json unavailable" };
    }

    schemaRegistry.registerNodeType("ai_thread", {
      namespace: "memory",
      privacyScope: "private",
      uri: "schema:Conversation",
      description: "Unified AI Context Router cross-surface conversation thread",
    });

    const raw = JSON.parse(fs.readFileSync(threadsPath, "utf8"));
    const threads = Array.isArray(raw && raw.threads) ? raw.threads : [];
    const activeThreadId = raw && raw.activeThreadId ? String(raw.activeThreadId) : null;
    let threadCount = 0;

    for (const t of threads) {
      if (!t || !t.threadId) continue;
      const nodeId = `thread:${t.threadId}`;
      const surface = t.activeSurface && t.activeSurface.surface ? String(t.activeSurface.surface) : "";
      const isActive = Boolean(activeThreadId && t.threadId === activeThreadId);
      const privacyScope = t.privacyMax === "household" ? "household" : "private";
      store.upsertNode({
        id: nodeId,
        type: "ai_thread",
        label: String(t.title || t.threadId).slice(0, 80),
        aliases: [t.threadId, t.primaryAgySessionId, t.agyConversationId].filter(Boolean),
        tags: ["ai-thread", surface, t.status || "active", isActive ? "active" : ""].filter(Boolean),
        namespace: "memory",
        privacyScope,
        source: "context-router",
        observedAt: t.updatedAt || t.createdAt || null,
        attrs: {
          threadId: t.threadId,
          status: t.status || "active",
          isActive,
          workspace: t.workspace || null,
          surface: surface || null,
          primaryAgySessionId: t.primaryAgySessionId || null,
          agyConversationId: t.agyConversationId || null,
          rollingSummary: t.rollingSummary || "",
          turnCount: Array.isArray(t.recentTurns) ? t.recentTurns.length : 0,
          workloadCount: Array.isArray(t.linkedWorkloads) ? t.linkedWorkloads.length : 0,
        },
      });
      threadCount += 1;

      if (surface) {
        const directAppId = `app:${surface}`;
        const slugAppId = `app:${slugify(surface)}`;
        const appId = store.getNode(directAppId) ? directAppId : store.getNode(slugAppId) ? slugAppId : null;
        if (appId) {
          store.upsertEdge({
            from: nodeId,
            to: appId,
            type: "ACTIVE_ON",
            namespace: "memory",
            privacyScope,
            source: "context-router",
          });
        }
      }
      if (t.primaryAgySessionId) {
        const agyNodeId = `agy:${t.primaryAgySessionId}`;
        if (store.getNode(agyNodeId)) {
          store.upsertEdge({
            from: nodeId,
            to: agyNodeId,
            type: "LINKED_SESSION",
            namespace: "memory",
            privacyScope,
            source: "context-router",
          });
        }
      }
    }

    return { ok: true, threadCount };
  },
  {
    namespace: "memory",
    description: "Ingests Unified AI Context Router cross-surface threads from ~/.cluster/ai-threads.json",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "drive-catalog",
  (store, ctx = {}) => {
    const dbPath =
      ctx.driveIndexDbPath ||
      path.join(os.homedir(), ".cluster", "data", "drive-indexer", "drive-index.db");
    if (!sqliteMod || typeof sqliteMod.DatabaseSync !== "function" || !fs.existsSync(dbPath)) {
      return { ok: false, skipped: true, reason: "drive-index.db unavailable" };
    }

    schemaRegistry.registerNodeType("drive_document", {
      namespace: "personal",
      privacyScope: "private",
      uri: "schema:DigitalDocument",
      description: "Google Drive file indexed by drive-indexer",
    });
    schemaRegistry.registerNodeType("drive_folder", {
      namespace: "personal",
      privacyScope: "private",
      uri: "schema:Collection",
      description: "Google Drive folder indexed by drive-indexer",
    });
    schemaRegistry.registerEdgeType("CONTAINED_IN", {
      namespace: "personal",
      uri: "schema:isPartOf",
      description: "File contained inside a Google Drive folder",
    });

    const driveIntId = "integration:google-drive";
    if (!store.getNode(driveIntId)) {
      store.upsertNode({
        id: driveIntId,
        type: "integration",
        label: "Google Drive",
        aliases: ["google-drive", "gdrive"],
        tags: ["google-drive", "storage", "personal"],
        namespace: "personal",
        privacyScope: "lan",
        source: "drive-catalog",
        attrs: { provider: "Google Drive" },
      });
    }
    if (store.getNode("app:waymark")) {
      store.upsertEdge({
        from: "app:waymark",
        to: driveIntId,
        type: "DEPENDS_ON",
        namespace: "personal",
        privacyScope: "lan",
        source: "drive-catalog",
      });
    } else if (store.getNode("host:workstation-1")) {
      store.upsertEdge({
        from: "host:workstation-1",
        to: driveIntId,
        type: "HOSTS",
        namespace: "personal",
        privacyScope: "lan",
        source: "drive-catalog",
      });
    }

    const existingSheetIds = new Set();
    for (const node of Object.values((store.state && store.state.nodes) || {})) {
      if (node && node.type === "waymark_sheet" && node.attrs && node.attrs.sheetId) {
        existingSheetIds.add(String(node.attrs.sheetId));
      }
    }
    const excludedCtx = getExcludedContextDocIds(ctx.contextSyncStatePath);

    let db;
    try {
      db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    } catch {
      db = new sqliteMod.DatabaseSync(dbPath);
    }

    let folderCount = 0;
    let documentCount = 0;
    const folderNodeByPath = new Map();

    try {
      const folders = db
        .prepare(`
          SELECT account, file_id, name, folder_path, modified_time, web_view_link
          FROM files
          WHERE trashed = 0 AND ignore_reason IS NULL
            AND mime_type = 'application/vnd.google-apps.folder'
          ORDER BY modified_time DESC
          LIMIT 100
        `)
        .all();

      for (const fld of folders) {
        const fullPath = fld.folder_path ? `${fld.folder_path}/${fld.name}` : fld.name;
        const fldSlug = slugify(`${fullPath}_${String(fld.file_id).slice(-6)}`);
        if (!fldSlug) continue;
        const fldNodeId = `drive_folder:${fldSlug}`;
        folderNodeByPath.set(`${fld.account}:${fullPath}`, fldNodeId);
        if (!folderNodeByPath.has(fullPath)) folderNodeByPath.set(fullPath, fldNodeId);
        store.upsertNode({
          id: fldNodeId,
          type: "drive_folder",
          label: fld.name || fullPath,
          aliases: [fld.file_id, fullPath].filter(Boolean),
          tags: ["google-drive", "folder"],
          namespace: "personal",
          privacyScope: "private",
          source: "drive-catalog",
          observedAt: fld.modified_time || null,
          attrs: {
            fileId: fld.file_id,
            account: fld.account,
            folderPath: fullPath,
            webViewLink: fld.web_view_link || null,
          },
        });
        store.upsertEdge({
          from: fldNodeId,
          to: driveIntId,
          type: "STORED_IN",
          namespace: "personal",
          privacyScope: "private",
          source: "drive-catalog",
        });
        folderCount += 1;
      }

      const docs = db
        .prepare(`
          SELECT f.account, f.file_id, f.name, f.mime_type, f.folder_path,
                 f.modified_time, f.owned_by_me, f.web_view_link,
                 u.doc_kind, u.summary, u.tags_json, u.privacy_scope,
                 u.waymark_template, u.waymark_action
          FROM files f
          LEFT JOIN file_understanding u
            ON u.account = f.account AND u.file_id = f.file_id
          WHERE f.trashed = 0 AND f.ignore_reason IS NULL
            AND f.mime_type != 'application/vnd.google-apps.folder'
          ORDER BY f.modified_time DESC
          LIMIT 350
        `)
        .all();

      for (const doc of docs) {
        if (documentCount >= 250) break;
        const isSheet = doc.mime_type === "application/vnd.google-apps.spreadsheet";
        if (isSheet && existingSheetIds.has(String(doc.file_id))) continue;
        // Skip generated 01..05 Context Docs so syncing to Drive never self-echoes back into KG
        if (excludedCtx.docFileIds.has(String(doc.file_id))) continue;
        if (
          doc.mime_type === "application/vnd.google-apps.document" &&
          excludedCtx.folderName &&
          String(doc.folder_path || "").includes(excludedCtx.folderName)
        ) {
          continue;
        }
        const docSlug = slugify(`${doc.name}_${String(doc.file_id).slice(-8)}`);
        if (!docSlug) continue;
        const docNodeId = `drive_document:${docSlug}`;
        let extraTags = [];
        try {
          if (doc.tags_json) extraTags = JSON.parse(doc.tags_json);
        } catch {}
        const privacyScope = doc.privacy_scope || "private";
        store.upsertNode({
          id: docNodeId,
          type: "drive_document",
          label: doc.name || doc.file_id,
          aliases: [doc.file_id].filter(Boolean),
          tags: [
            "google-drive",
            doc.doc_kind || null,
            doc.waymark_template || null,
            ...(Array.isArray(extraTags) ? extraTags : []),
          ].filter(Boolean),
          namespace: "personal",
          privacyScope,
          source: "drive-catalog",
          observedAt: doc.modified_time || null,
          attrs: {
            fileId: doc.file_id,
            account: doc.account,
            mimeType: doc.mime_type,
            folderPath: doc.folder_path || "",
            ownedByMe: Boolean(doc.owned_by_me),
            webViewLink: doc.web_view_link || null,
            docKind: doc.doc_kind || null,
            summary: doc.summary || null,
            waymarkTemplate: doc.waymark_template || null,
            waymarkAction: doc.waymark_action || null,
          },
        });
        store.upsertEdge({
          from: docNodeId,
          to: driveIntId,
          type: "STORED_IN",
          namespace: "personal",
          privacyScope,
          source: "drive-catalog",
        });
        const parentFldId =
          folderNodeByPath.get(`${doc.account}:${doc.folder_path}`) ||
          folderNodeByPath.get(doc.folder_path);
        if (parentFldId) {
          store.upsertEdge({
            from: docNodeId,
            to: parentFldId,
            type: "CONTAINED_IN",
            namespace: "personal",
            privacyScope,
            source: "drive-catalog",
          });
        }
        documentCount += 1;
      }
    } finally {
      try { db.close(); } catch {}
    }

    return { ok: true, folderCount, documentCount };
  },
  {
    namespace: "personal",
    description: "Ingests crawled Google Drive folders and documents from drive-index.db",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "identities",
  (store, ctx = {}) => collectIdentities(store, ctx),
  {
    namespace: "personal",
    description: "Resolves household people, identities, and links across rooms, devices, hosts, and Drive docs",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "video-studio",
  (store, ctx = {}) => {
    const projectsRoot =
      (ctx && ctx.videoStudioProjectsDir) ||
      path.join(os.homedir(), ".cluster", "data", "video-studio", "projects");
    if (!fs.existsSync(projectsRoot)) {
      return { ok: true, videoCount: 0, federatedLinksCount: 0 };
    }
    let videoCount = 0;
    let federatedLinksCount = 0;
    let dirs = [];
    try {
      dirs = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      return { ok: true, videoCount: 0, federatedLinksCount: 0 };
    }
    for (const d of dirs) {
      const metaPath = path.join(projectsRoot, d.name, "meta.json");
      if (!fs.existsSync(metaPath)) continue;
      let meta = null;
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      } catch {}
      if (!meta) continue;
      const pid = String(meta.id || d.name).trim();
      const vidNodeId = `video:${pid}`;
      const vgPath = path.join(projectsRoot, d.name, "video-graph.json");
      let vg = null;
      if (fs.existsSync(vgPath)) {
        try {
          vg = JSON.parse(fs.readFileSync(vgPath, "utf8"));
        } catch {}
      }
      const fedLinks = (vg && vg.federation && Array.isArray(vg.federation.links)) ? vg.federation.links : [];
      const lGraphPath = path.join(path.dirname(projectsRoot), "benchmarks", "learning-graph.json");
      let lGraph = null;
      if (fs.existsSync(lGraphPath)) {
        try {
          lGraph = JSON.parse(fs.readFileSync(lGraphPath, "utf8"));
        } catch {}
      }
      const lgNode =
        lGraph && Array.isArray(lGraph.nodes)
          ? lGraph.nodes.find((n) => n.id === vidNodeId)
          : null;
      const lgAttrs = (lgNode && lgNode.attrs) || {};
      store.upsertNode({
        id: vidNodeId,
        type: "video",
        label: meta.title || pid,
        aliases: [pid, meta.youtube && meta.youtube.videoId].filter(Boolean),
        tags: [
          "video-studio",
          meta.format || "16:9",
          meta.status || "draft",
          lgAttrs.artStyleClass && lgAttrs.artStyleClass !== "unknown" ? lgAttrs.artStyleClass : "",
          lgAttrs.topicCluster || "",
          ...(Array.isArray(meta.tags) ? meta.tags.slice(0, 6) : []),
        ].filter(Boolean),
        namespace: "personal",
        privacyScope: meta.youtube && meta.youtube.privacyStatus === "public" ? "public" : "private",
        source: "video-studio",
        observedAt: (vg && vg.updatedAt) || meta.updatedAt || null,
        attrs: {
          projectId: pid,
          format: meta.format || "16:9",
          status: meta.status || "draft",
          youtubeUrl: (meta.youtube && meta.youtube.url) || null,
          localGraphUrl: `/video-studio/api/projects/${encodeURIComponent(pid)}/graph`,
          learningGraphUrl: "/video-studio/api/benchmark/graph",
          localNodeCount: vg && Array.isArray(vg.nodes) ? vg.nodes.length : 0,
          localEdgeCount: vg && Array.isArray(vg.edges) ? vg.edges.length : 0,
          federationTargets: fedLinks.map((l) => l.targetNodeId).filter(Boolean),
          ...(lgAttrs.movementScore !== undefined ? { movementScore: lgAttrs.movementScore } : {}),
          ...(lgAttrs.cutsPerMin !== undefined ? { cutsPerMin: lgAttrs.cutsPerMin } : {}),
          ...(lgAttrs.meanLuma !== undefined ? { meanLuma: lgAttrs.meanLuma } : {}),
          ...(lgAttrs.artStyleClass ? { artStyleClass: lgAttrs.artStyleClass } : {}),
          ...(lgAttrs.topicCluster ? { topicCluster: lgAttrs.topicCluster } : {}),
          ...(lgAttrs.heroDof !== undefined ? { heroDof: lgAttrs.heroDof } : {}),
          ...(lgAttrs.lifeRulesEnforced !== undefined ? { lifeRulesEnforced: lgAttrs.lifeRulesEnforced } : {}),
        },
      });
      if (store.getNode("app:video-studio")) {
        store.upsertEdge({
          from: vidNodeId,
          to: "app:video-studio",
          type: "STORED_IN",
          namespace: "personal",
          source: "video-studio",
        });
      }
      for (const fl of fedLinks) {
        if (!fl || !fl.targetNodeId || !store.getNode(fl.targetNodeId)) continue;
        store.upsertEdge({
          from: vidNodeId,
          to: fl.targetNodeId,
          type: "FEDERATES_WITH",
          namespace: "personal",
          source: "video-studio",
          attrs: { localNodeId: fl.localNodeId || null, targetLabel: fl.targetLabel || null },
        });
        federatedLinksCount++;
      }
      if (lGraph && Array.isArray(lGraph.edges)) {
        for (const le of lGraph.edges) {
          if (le && le.type === "IMPROVED_OVER" && le.from === vidNodeId && store.getNode(le.to)) {
            store.upsertEdge({
              from: vidNodeId,
              to: le.to,
              type: "RELATES_TO",
              namespace: "personal",
              source: "video-studio",
              attrs: { relation: "IMPROVED_OVER", ...(le.attrs || {}) },
            });
          }
        }
      }
      videoCount++;
    }
    return { ok: true, videoCount, federatedLinksCount };
  },
  {
    namespace: "personal",
    description: "Federates Video Studio projects and lightweight links from per-video video-graph.json files",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "gumbridge-discourse",
  (store, ctx = {}) => {
    const dStore = createDiscourseStore(ctx.discourseDbPath || null);
    if (!dStore.isAvailable() || !fs.existsSync(dStore.dbPath)) {
      return { ok: false, skipped: true, reason: "doc-discourse.db unavailable" };
    }
    const docs =
      typeof dStore.listDocsBalanced === "function"
        ? dStore.listDocsBalanced({ perSourceLimit: 45, totalLimit: 320, excludeVault: true })
        : dStore.listDocs({ limit: 320, excludeVault: true });
    const excludedCtx = getExcludedContextDocIds(ctx.contextSyncStatePath);
    let docCount = 0;
    let promotedEntities = 0;
    let bridgedEdges = 0;
    let subgraphHubs = 0;

    // Build lookup from normalized label/alias -> existing core nodeId so discourse entities feather into known apps/biomes/devices
    const coreByLabel = new Map();
    const coreTypesForLink = new Set([
      "app",
      "shared_lib",
      "integration",
      "host",
      "device",
      "room",
      "person",
      "biome",
      "world_prop",
      "animation_pack",
      "animation_family",
    ]);
    for (const n of Object.values((store.state && store.state.nodes) || {})) {
      if (!n || n.type === "doc_entity" || n.type === "discourse_doc") continue;
      if (n.label) coreByLabel.set(String(n.label).toLowerCase(), n.id);
      if (coreTypesForLink.has(n.type)) {
        const shortId = String(n.id).split(":").slice(1).join(":");
        if (shortId) {
          coreByLabel.set(shortId.toLowerCase(), n.id);
          coreByLabel.set(shortId.replace(/[-_]+/g, " ").toLowerCase(), n.id);
        }
      }
      for (const a of n.aliases || []) {
        if (a) coreByLabel.set(String(a).toLowerCase(), n.id);
      }
    }

    // Explicit canonical aliases for high-value feathering bridges
    const canonicalAliases = [
      ["blink the end", "app:blink-breaker"],
      ["the end of us", "app:blink-breaker"],
      ["b2e", "app:blink-breaker"],
      ["waymarkconnect", "app:waymark"],
      ["waymark", "app:waymark"],
      ["stagekit", "app:video-studio"],
      ["video studio", "app:video-studio"],
      ["polly", "app:pocket-call"],
      ["pocket call", "app:pocket-call"],
      ["even caster", "app:even-caster"],
      ["home hub", "app:home-hub"],
      ["mqtt profiler", "app:mqtt-profiler"],
      ["agent studio", "app:agent-studio"],
      ["riddle's diary", "app:riddles-diary"],
      ["cad studio", "app:cad-studio"],
    ];
    for (const [alias, targetId] of canonicalAliases) {
      if (store.getNode(targetId) && !coreByLabel.has(alias)) {
        coreByLabel.set(alias, targetId);
      }
    }

    const ensureAnchorId = (preferredId, sourceKind) => {
      if (preferredId && store.getNode(preferredId)) return preferredId;
      const fallbackByKind = {
        "blink-book": "app:blink-breaker",
        "video-studio": "app:video-studio",
        "waymark-sheet": "app:waymark",
        "pocket-call": "app:pocket-call",
        "agent-output": "app:agent-studio",
        "riddles-diary": "app:riddles-diary",
        "google-drive": "integration:google-drive",
        "repo-doc": "app:knowledge-graph",
      };
      const fb = fallbackByKind[sourceKind];
      if (fb && store.getNode(fb)) return fb;
      if (store.getNode("app:knowledge-graph")) return "app:knowledge-graph";
      return null;
    };

    const SUBGRAPH_LABELS = {
      "subgraph:blink-the-end-book": "Sub-Graph: The End of Us (Blink the End Book)",
      "subgraph:video-studio-scripts": "Sub-Graph: Video Studio Scripts",
      "subgraph:waymark-workboards": "Sub-Graph: Waymark Engineering Workboards",
      "subgraph:agent-outputs": "Sub-Graph: Agent Outputs & Reports",
    };
    const createdHubs = new Map();
    const subgraphEntityIndex = new Map(); // `${subgraphId}::${normLabel}` -> nodeId

    for (const summary of docs) {
      const fullDoc = dStore.getDoc(summary.docId);
      if (!fullDoc) continue;
      if (String(fullDoc.privacyScope || "private").toLowerCase() === "vault") continue;
      // Anti-echo filter: skip generated 00..05 Gemini Context Docs
      const lowerTitle = String(fullDoc.title || "").trim().toLowerCase();
      if (excludedCtx.docTitles.has(lowerTitle)) continue;
      if (fullDoc.sourceFileId && excludedCtx.docFileIds.has(String(fullDoc.sourceFileId))) continue;
      if (fullDoc.docId && excludedCtx.docFileIds.has(String(fullDoc.docId))) continue;

      const docSlug = slugify(fullDoc.docId);
      const discNodeId = `discourse_doc:${docSlug}`;
      const parentId = ensureAnchorId(fullDoc.parentNodeId, fullDoc.sourceKind);
      const sgId = String(fullDoc.subgraphId || "").trim();
      const domain = fullDoc.domain || "engineering";
      const safePrivacy = fullDoc.privacyScope === "public" ? "public" : "private";

      store.upsertNode({
        id: discNodeId,
        type: "discourse_doc",
        label: fullDoc.title || fullDoc.docId,
        aliases: [fullDoc.docId],
        tags: ["gumbridge", fullDoc.genre || "general", fullDoc.sourceKind || "document", `domain:${domain}`].filter(Boolean),
        namespace: "discourse",
        privacyScope: safePrivacy,
        source: "gumbridge-discourse",
        observedAt: fullDoc.updatedAt || null,
        attrs: {
          docId: fullDoc.docId,
          parentNodeId: parentId,
          subgraphId: sgId || null,
          domain,
          genre: fullDoc.genre,
          sourceKind: fullDoc.sourceKind,
          extractor: fullDoc.extractor,
          entityCount: fullDoc.entityCount,
          mentionCount: fullDoc.mentionCount,
          bridgeCount: fullDoc.bridgeCount,
          subtypeCounts: fullDoc.subtypeCounts,
          resolvedAnchorDates: fullDoc.resolvedAnchorDates,
          decontextualizedSummary: String(fullDoc.decontextualizedText || "").slice(0, 500),
          bridgeAnchors: (fullDoc.bridges || [])
            .slice(0, 10)
            .map((b) => `${b.anaphor} [${b.subtypeString} -> ${b.antecedent}]`),
        },
      });
      docCount += 1;

      if (sgId) {
        let hubId = createdHubs.get(sgId);
        if (!hubId) {
          hubId = `discourse_doc:${slugify(sgId)}`;
          const hubAnchor = ensureAnchorId(parentId, fullDoc.sourceKind);
          store.upsertNode({
            id: hubId,
            type: "discourse_doc",
            label: SUBGRAPH_LABELS[sgId] || `Sub-Graph: ${sgId}`,
            aliases: [sgId],
            tags: ["gumbridge", "subgraph", fullDoc.sourceKind || "document", `domain:${domain}`],
            namespace: "discourse",
            privacyScope: safePrivacy,
            source: "gumbridge-discourse",
            observedAt: fullDoc.updatedAt || null,
            attrs: {
              subgraphId: sgId,
              isSubgraphHub: true,
              sourceKind: fullDoc.sourceKind,
              domain,
              parentNodeId: hubAnchor,
            },
          });
          if (hubAnchor && hubAnchor !== hubId) {
            store.upsertEdge({
              from: hubAnchor,
              to: hubId,
              type: "FEDERATES_WITH",
              namespace: "discourse",
              privacyScope: safePrivacy,
              source: "gumbridge-discourse",
              attrs: { subgraphId: sgId, sourceKind: fullDoc.sourceKind },
            });
          }
          createdHubs.set(sgId, hubId);
          subgraphHubs += 1;
        }
        store.upsertEdge({
          from: discNodeId,
          to: hubId,
          type: "CONTAINED_IN",
          namespace: "discourse",
          privacyScope: safePrivacy,
          source: "gumbridge-discourse",
          attrs: { subgraphId: sgId },
        });
      }

      if (parentId) {
        store.upsertEdge({
          from: parentId,
          to: discNodeId,
          type: "FEDERATES_WITH",
          namespace: "discourse",
          privacyScope: safePrivacy,
          source: "gumbridge-discourse",
          attrs: {
            bridgeCount: fullDoc.bridgeCount,
            entityCount: fullDoc.entityCount,
            subgraphId: sgId || null,
          },
        });
        const parentNode = store.getNode(parentId);
        if (parentNode && !sgId) {
          parentNode.attrs = {
            ...(parentNode.attrs || {}),
            discourseDocId: fullDoc.docId,
            bridgeCount: fullDoc.bridgeCount,
            decontextualizedSummary: String(fullDoc.decontextualizedText || "").slice(0, 400),
            resolvedAnchorDates: fullDoc.resolvedAnchorDates,
          };
        }
      }

      // Salience-gated promotion with cross-chapter entity deduplication inside each sub-graph
      const entityByKey = new Map((fullDoc.entities || []).map((e) => [e.entityKey, e]));
      const entityKeyToNodeId = new Map();
      const promoteEntity = (ent) => {
        if (!ent || entityKeyToNodeId.has(ent.entityKey)) return entityKeyToNodeId.get(ent.entityKey);
        const normLabel = String(ent.label || "").trim().toLowerCase();
        const strippedLabel = normLabel.replace(/^(?:the|a|an)\s+/i, "").trim();
        const matchedCore = coreByLabel.get(normLabel) || coreByLabel.get(strippedLabel);
        let entNodeId = matchedCore;
        if (!entNodeId && sgId) {
          const sgKey = `${sgId}::${strippedLabel || normLabel}`;
          entNodeId = subgraphEntityIndex.get(sgKey);
          if (!entNodeId) {
            entNodeId = `doc_entity:${slugify(sgId)}_${slugify(strippedLabel || ent.entityKey)}`;
            subgraphEntityIndex.set(sgKey, entNodeId);
          }
        }
        if (!entNodeId) {
          entNodeId = `doc_entity:${docSlug}_${slugify(ent.entityKey)}`;
        }
        if (!matchedCore && !store.getNode(entNodeId)) {
          store.upsertNode({
            id: entNodeId,
            type: "doc_entity",
            label: ent.label,
            aliases: [ent.entityKey],
            tags: ["gumbridge", ent.type || "abstract", `infstat:${ent.infstat || "new"}`, `domain:${domain}`],
            namespace: "discourse",
            privacyScope: safePrivacy,
            source: "gumbridge-discourse",
            confidence: ent.salience,
            observedAt: fullDoc.updatedAt || null,
            attrs: {
              docId: fullDoc.docId,
              subgraphId: sgId || null,
              domain,
              entityKey: ent.entityKey,
              entityKind: ent.type,
              infstat: ent.infstat,
              salience: ent.salience,
              mentionCount: ent.mentionCount,
              bridgeInDegree: ent.bridgeInDegree,
              bridgeOutDegree: ent.bridgeOutDegree,
            },
          });
          promotedEntities += 1;
        }
        entityKeyToNodeId.set(ent.entityKey, entNodeId);
        store.upsertEdge({
          from: discNodeId,
          to: entNodeId,
          type: "ABOUT",
          namespace: "discourse",
          privacyScope: safePrivacy,
          source: "gumbridge-discourse",
          confidence: ent.salience,
        });
        return entNodeId;
      };

      const salient = (fullDoc.entities || []).filter(
        (e) => e.salience >= 0.55 || e.bridgeInDegree >= 1 || e.mentionCount >= 2
      );
      for (const ent of salient.slice(0, 6)) {
        promoteEntity(ent);
      }

      for (const b of fullDoc.bridges || []) {
        if ((Number(b.confidence) || 0) < 0.6) continue;
        const toId = entityKeyToNodeId.get(b.antecedentEntityKey) || promoteEntity(entityByKey.get(b.antecedentEntityKey));
        const fromId = entityKeyToNodeId.get(b.anaphorEntityKey) || promoteEntity(entityByKey.get(b.anaphorEntityKey));
        if (!fromId || !toId || fromId === toId) continue;
        store.upsertEdge({
          from: fromId,
          to: toId,
          type: "BRIDGES_TO",
          qualifier: `${slugify(b.subtypeString)}_${slugify(fullDoc.docId).slice(0, 18)}`,
          namespace: "discourse",
          privacyScope: safePrivacy,
          source: "gumbridge-discourse",
          confidence: b.confidence,
          attrs: {
            docId: fullDoc.docId,
            subgraphId: sgId || null,
            domain,
            subtypes: b.subtypes,
            subtypeString: b.subtypeString,
            family: b.family,
            kgEdgeHint: b.kgEdgeHint,
            anaphor: b.anaphor,
            antecedent: b.antecedent,
            rationale: b.rationale,
            resolvedDate: b.resolvedDate,
            evidenceSnippet: b.evidenceSnippet,
          },
        });
        bridgedEdges += 1;
      }
    }

    return { ok: true, docCount, subgraphHubs, promotedEntities, bridgedEdges };
  },
  {
    namespace: "discourse",
    description: "Federates GUMBridge document discourse graphs and sub-graphs (including Blink the End book) from doc-discourse.db",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "code-bridges",
  (store, ctx = {}) => {
    const cStore = createCodeStore(ctx.codeDbPath || null);
    if (!cStore.isAvailable() || !fs.existsSync(cStore.dbPath)) {
      return { ok: false, skipped: true, reason: "code-graph.db unavailable" };
    }
    const stats = cStore.getStats();
    const ownerStats = cStore.federatedJoinWithCore(store.dbPath, { limit: 200 });
    let annotatedNodes = 0;
    let bridgedEdges = 0;

    for (const row of ownerStats) {
      const node = store.state.nodes && store.state.nodes[row.ownerNodeId];
      if (!node) continue;
      store.upsertNode({
        ...node,
        attrs: {
          ...(node.attrs || {}),
          codeFileCount: row.fileCount,
          codeSymbolCount: row.symbolCount,
          codeBridgeCount: row.bridgeCount,
        },
      });
      annotatedNodes += 1;
    }

    const cross = cStore.listCrossOwnerBridges({ limit: 300 });
    for (const cb of cross) {
      if (!store.state.nodes || !store.state.nodes[cb.fromOwner] || !store.state.nodes[cb.toOwner]) {
        continue;
      }
      store.upsertEdge({
        from: cb.fromOwner,
        to: cb.toOwner,
        type: "BRIDGES_TO",
        qualifier: `code_${cb.bridgeKind}`,
        namespace: "code",
        privacyScope: "public",
        source: "code-bridges",
        confidence: cb.confidence,
        attrs: {
          bridgeKind: cb.bridgeKind,
          subtype: cb.subtype,
          family: cb.family,
          kgEdgeHint: cb.kgEdgeHint,
          contractCount: cb.count,
          sampleContracts: cb.sampleContracts,
        },
      });
      bridgedEdges += 1;
    }

    return {
      ok: true,
      fileCount: stats.fileCount,
      symbolCount: stats.symbolCount,
      bridgeCount: stats.bridgeCount,
      annotatedNodes,
      bridgedEdges,
    };
  },
  {
    namespace: "code",
    description: "Federates code-graph.db cross-boundary contract bridges onto core app & shared_lib nodes",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "game-studio-assets",
  (store, ctx = {}) => {
    const repoRoot = (ctx && ctx.repoRoot) || path.resolve(__dirname, "..", "..");
    const rosterPath = path.join(repoRoot, "apps", "game-studio", "studio-roster.json");
    if (!fs.existsSync(rosterPath)) {
      return { ok: true, gameCount: 0, assetCount: 0 };
    }
    let roster = null;
    try {
      roster = JSON.parse(fs.readFileSync(rosterPath, "utf8"));
    } catch {
      return { ok: false, error: "Invalid studio-roster.json", gameCount: 0, assetCount: 0 };
    }
    const studioId = "studio:pocket-cloud-game-studio";
    store.upsertNode({
      id: studioId,
      type: "studio",
      label: roster.studioName || "Pocket Cloud Game Studio",
      aliases: ["game-studio", "Pocket Cloud Game Studio"],
      tags: ["game-studio", "organization"],
      namespace: "personal",
      privacyScope: "public",
      source: "game-studio-assets",
      attrs: {
        tagline: roster.tagline || "",
        defaultTvNode: roster.defaultTvNode || "game-host-1",
        gameCount: Array.isArray(roster.games) ? roster.games.length : 0,
      },
    });
    if (store.getNode && store.getNode("app:game-studio")) {
      store.upsertEdge({
        from: "app:game-studio",
        to: studioId,
        type: "OWNS",
        qualifier: "studio_org",
        namespace: "personal",
        privacyScope: "public",
        source: "game-studio-assets",
        confidence: 1.0,
      });
    }

    let totalAssets = 0;
    let gameCount = 0;
    for (const game of Array.isArray(roster.games) ? roster.games : []) {
      if (!game || !game.id) continue;
      gameCount += 1;
      const appNodeId = `app:${game.appName || game.id}`;
      store.upsertEdge({
        from: studioId,
        to: appNodeId,
        type: "PRODUCES",
        qualifier: game.dimension || "game",
        namespace: "personal",
        privacyScope: "public",
        source: "game-studio-assets",
        confidence: 1.0,
      });

      const manifestPath = game.assetManifestRel ? path.join(repoRoot, game.assetManifestRel) : "";
      if (!manifestPath || !fs.existsSync(manifestPath)) continue;
      let manifest = null;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      } catch {
        continue;
      }
      const assets = Array.isArray(manifest && manifest.assets) ? manifest.assets : [];
      for (const a of assets) {
        if (!a || !a.assetId) continue;
        const nid = `game_asset:${game.id}:${a.assetId}`;
        store.upsertNode({
          id: nid,
          type: "game_asset",
          label: a.fileName || a.assetId,
          aliases: [a.assetId, a.path],
          tags: [game.id, game.dimension || "game", a.kind || "asset", a.origin || "unknown", a.qaStatus || "verified"],
          namespace: "personal",
          privacyScope: "public",
          source: "game-studio-assets",
          observedAt: a.verifiedAt || manifest.generatedAt || null,
          attrs: {
            gameId: game.id,
            path: a.path,
            kind: a.kind,
            origin: a.origin,
            generator: a.generator,
            host: a.host || "workstation-1",
            prompt: a.prompt,
            sha256: a.sha256,
            pHash: a.pHash || null,
            bytes: a.bytes,
            polyCount: a.polyCount || null,
            vertexCount: a.vertexCount || null,
            width: a.width || null,
            height: a.height || null,
            qaStatus: a.qaStatus,
            uniquenessVerified: true,
            historyCount: Array.isArray(a.history) ? a.history.length : 0,
            usedByCount: Array.isArray(a.usedBy) ? a.usedBy.length : 0,
          },
        });
        if (store.getNode && store.getNode(appNodeId)) {
          store.upsertEdge({
            from: appNodeId,
            to: nid,
            type: "DEPENDS_ON",
            qualifier: "game_asset",
            namespace: "personal",
            privacyScope: "public",
            source: "game-studio-assets",
            confidence: 1.0,
          });
          store.upsertEdge({
            from: nid,
            to: appNodeId,
            type: "VERIFIED_BY",
            qualifier: "asset_graph_audit",
            namespace: "personal",
            privacyScope: "public",
            source: "game-studio-assets",
            confidence: 1.0,
          });
        }
        const hostNodeId = `host:${a.host || "workstation-1"}`;
        if (store.getNode && store.getNode(hostNodeId)) {
          store.upsertEdge({
            from: nid,
            to: hostNodeId,
            type: "PRODUCED_BY",
            qualifier: a.origin || "generator",
            namespace: "personal",
            privacyScope: "public",
            source: "game-studio-assets",
            confidence: 1.0,
          });
        }
        for (const pid of Array.isArray(a.parentAssetIds) ? a.parentAssetIds : []) {
          store.upsertEdge({
            from: nid,
            to: `game_asset:${game.id}:${pid}`,
            type: "DERIVED_FROM",
            qualifier: "asset_lineage",
            namespace: "personal",
            privacyScope: "public",
            source: "game-studio-assets",
            confidence: 1.0,
          });
        }
        totalAssets += 1;
      }

      if (store.getNode && store.getNode(appNodeId)) {
        const appNode = store.getNode(appNodeId);
        const extraAttrs = { assetManifestCount: assets.length, studioId };
        if (game.balanceReportRel) {
          const bp = path.join(repoRoot, game.balanceReportRel);
          if (fs.existsSync(bp)) {
            try {
              const br = JSON.parse(fs.readFileSync(bp, "utf8"));
              extraAttrs.combatBalanceScore = br.balanceScore;
              extraAttrs.combatBalanceRuns = br.totalRuns;
              extraAttrs.combatBalanceUpdatedAt = br.updatedAt;
            } catch {}
          }
        }
        if (game.loopSnapshotRel) {
          const sp = path.join(repoRoot, game.loopSnapshotRel);
          if (fs.existsSync(sp)) {
            try {
              const sn = JSON.parse(fs.readFileSync(sp, "utf8"));
              extraAttrs.swarmRuns = sn.totalRuns || (sn.metrics && sn.metrics.runs) || null;
            } catch {}
          }
        }
        store.upsertNode({
          ...appNode,
          attrs: { ...(appNode.attrs || {}), ...extraAttrs },
        });
      }
    }

    return { ok: true, gameCount, assetCount: totalAssets };
  },
  {
    namespace: "personal",
    description: "Ingests Pocket Cloud Game Studio roster, Blink Breaker 2D & Chrono-Spark 3D game_asset provenance, and balance/loop metrics",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "animation-stack",
  (store, ctx = {}) => {
    const repoRoot = ctx.repoRoot || path.resolve(__dirname, "..", "..");
    let ont = null;
    try {
      ont = require(path.join(repoRoot, "shared", "cel-sheet", "animation-ontology.js"));
    } catch {
      try {
        ont = require("../cel-sheet/animation-ontology.js");
      } catch {
        return { ok: false, skipped: true, reason: "animation-ontology.js unavailable" };
      }
    }

    const analysis = ont.analyzeAnimationStack({
      celStoreRoot: ctx.celStoreRoot || path.join(os.homedir(), ".cluster", "data", "cel-sheets"),
      motionRefsRoot: ctx.motionRefsRoot || path.join(os.homedir(), ".cluster", "data", "video-studio", "motion-references"),
      motionClipsDir: ctx.motionClipsDir || path.join(repoRoot, "apps", "video-studio", "assets", "motion-clips"),
      omniLibraryRoot: ctx.omniLibraryRoot || path.join(os.homedir(), ".cluster", "data", "video-studio", "omni-director-library"),
    });

    const hasNode = (id) => Boolean(store.getNode && store.getNode(id));
    const anchorLib = hasNode("shared_lib:cel-sheet") ? "shared_lib:cel-sheet" : null;
    const anchorVs = hasNode("app:video-studio") ? "app:video-studio" : null;
    const anchorBlink = hasNode("app:blink-breaker") ? "app:blink-breaker" : null;

    for (const fam of analysis.families) {
      const nid = `anim_family:${fam.id}`;
      store.upsertNode({
        id: nid,
        type: "animation_family",
        label: `Animation Family: ${fam.label}`,
        aliases: [fam.id, fam.label],
        tags: ["animation", "family", fam.id],
        namespace: "creative",
        privacyScope: "public",
        source: "animation-stack",
        attrs: {
          topology: fam.topology,
          contactOrgans: fam.contactOrgans,
          retargetCompatible: fam.retargetCompatible,
          celPackCount: fam.celPackCount,
          hdCelPackCount: fam.hdCelPackCount,
          calibratedPackCount: fam.calibratedPackCount,
          motionRefCount: fam.motionRefCount,
          motionClipCount: fam.motionClipCount,
          movesetsCovered: fam.movesetsCovered,
        },
      });
      if (anchorLib) {
        store.upsertEdge({ from: nid, to: anchorLib, type: "DEPENDS_ON", namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 1.0 });
      }
      for (const compat of fam.retargetCompatible || []) {
        store.upsertEdge({ from: nid, to: `anim_family:${compat}`, type: "RELATES_TO", qualifier: "retarget_compatible", namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 0.9 });
      }
    }

    for (const ms of analysis.movesets) {
      const nid = `moveset:${ms.id}`;
      store.upsertNode({
        id: nid,
        type: "moveset_archetype",
        label: ms.label,
        aliases: [ms.id, ...(ms.clipAliases || [])],
        tags: ["animation", "moveset", ms.phase, ms.cameraGrammar].filter(Boolean),
        namespace: "creative",
        privacyScope: "public",
        source: "animation-stack",
        attrs: {
          phase: ms.phase,
          cameraGrammar: ms.cameraGrammar,
          requiredLandmarks: ms.requiredLandmarks,
          clipAliases: ms.clipAliases,
          families: ms.families,
        },
      });
      if (anchorVs) {
        store.upsertEdge({ from: nid, to: anchorVs, type: "SERVES", namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 1.0 });
      }
    }

    for (const p of analysis.packs) {
      const nid = `cel:${p.id}`;
      store.upsertNode({
        id: nid,
        type: "animation_pack",
        label: p.label,
        aliases: [p.id, ...(p.clips || [])],
        tags: ["animation", "cel-pack", p.family, p.sourceType, p.hd ? "hd-512" : "compact"].filter(Boolean),
        namespace: "creative",
        privacyScope: "public",
        source: "animation-stack",
        attrs: {
          family: p.family,
          sourceType: p.sourceType,
          license: p.license,
          sourceUrl: p.sourceUrl,
          frameCount: p.frameCount,
          frameW: p.frameW,
          frameH: p.frameH,
          hd: p.hd,
          clips: p.clips,
          movesets: p.movesets,
          calibrated: p.calibrated,
          qaScore: p.qaScore,
          qaPass: p.qaPass,
          heightM: p.heightM,
          relativeToMainChar: p.relativeToMainChar,
          scaleMult: p.scaleMult,
          sizeTier: p.sizeTier,
          scaleReference: "cel:hero-marcy",
          ecology: p.ecology || null,
        },
      });
      if (anchorLib) {
        store.upsertEdge({ from: nid, to: anchorLib, type: "PRODUCED_BY", qualifier: p.sourceType, namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 1.0 });
      }
      if (anchorVs && p.hd) {
        store.upsertEdge({ from: anchorVs, to: nid, type: "DEPENDS_ON", qualifier: "hd_cel_pack", namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 0.95 });
      }
      if (anchorBlink && (/^(hero|enemy|fx)-/.test(p.id) || p.sourceType === "premade-2d-import")) {
        store.upsertEdge({ from: anchorBlink, to: nid, type: "DEPENDS_ON", qualifier: "blink_cel_pack", namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 0.9 });
      }
    }

    for (const r of analysis.motionRefs) {
      const nid = `mref:${r.id}`;
      store.upsertNode({
        id: nid,
        type: "motion_reference",
        label: r.label,
        aliases: [r.id, r.action].filter(Boolean),
        tags: ["animation", "motion-ref", r.family, r.sourceKind].filter(Boolean),
        namespace: "creative",
        privacyScope: "public",
        source: "animation-stack",
        attrs: {
          family: r.family,
          action: r.action,
          sourceKind: r.sourceKind,
          license: r.license,
          durationSec: r.durationSec,
          costUsd: r.costUsd,
          contactAtSec: r.contactAtSec,
          movesets: r.movesets,
        },
      });
      if (anchorVs) {
        store.upsertEdge({ from: nid, to: anchorVs, type: "SERVES", qualifier: r.sourceKind, namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 1.0 });
      }
    }

    for (const c of analysis.motionClips) {
      const nid = `mclip:${c.id}`;
      store.upsertNode({
        id: nid,
        type: "motion_clip",
        label: c.label,
        aliases: [c.id],
        tags: ["animation", "bvh-clip", c.family].filter(Boolean),
        namespace: "creative",
        privacyScope: "public",
        source: "animation-stack",
        attrs: {
          family: c.family,
          durationSec: c.durationSec,
          movesets: c.movesets,
        },
      });
      if (anchorVs) {
        store.upsertEdge({ from: nid, to: anchorVs, type: "SERVES", qualifier: "motion_skeleton_clip", namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 1.0 });
      }
    }

    // Wire biome & world_prop nodes
    for (const b of analysis.biomes || []) {
      const nid = `biome:${b.id}`;
      store.upsertNode({
        id: nid,
        type: "biome",
        label: `Biome: ${b.label}`,
        aliases: [b.id, b.label, ...(b.blinkFloors || [])],
        tags: ["biome", "world", b.id],
        namespace: "creative",
        privacyScope: "public",
        source: "animation-stack",
        attrs: {
          summary: b.summary,
          blinkFloors: b.blinkFloors,
          palette: b.palette,
          families: b.families,
          propCount: b.propCount,
          hdPropCount: b.hdPropCount,
          propIds: b.propIds,
        },
      });
      if (anchorVs) store.upsertEdge({ from: nid, to: anchorVs, type: "SERVES", namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 1.0 });
      if (anchorBlink) store.upsertEdge({ from: nid, to: anchorBlink, type: "SERVES", namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 1.0 });
      for (const famId of b.families || []) {
        if (hasNode(`anim_family:${famId}`)) {
          store.upsertEdge({ from: `anim_family:${famId}`, to: nid, type: "INHABITS_BIOME", namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 0.9 });
        }
      }
    }

    for (const wp of analysis.worldProps || []) {
      const nid = `prop:${wp.id}`;
      store.upsertNode({
        id: nid,
        type: "world_prop",
        label: wp.label,
        aliases: [wp.id, wp.biome],
        tags: ["world-prop", "biome", wp.biome, wp.sourceType].filter(Boolean),
        namespace: "creative",
        privacyScope: "public",
        source: "animation-stack",
        attrs: {
          biome: wp.biome,
          sourceType: wp.sourceType,
          license: wp.license,
          sourceUrl: wp.sourceUrl,
          frameCount: wp.frameCount,
          frameW: wp.frameW,
          frameH: wp.frameH,
          hd: wp.hd,
          clips: wp.clips,
          qaScore: wp.qaScore,
          heightM: wp.heightM,
          relativeToMainChar: wp.relativeToMainChar,
          scaleMult: wp.scaleMult,
          sizeTier: wp.sizeTier,
          scaleReference: "cel:hero-marcy",
        },
      });
      if (hasNode(`biome:${wp.biome}`)) {
        store.upsertEdge({ from: nid, to: `biome:${wp.biome}`, type: "PLACED_IN_BIOME", namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 1.0 });
      }
      if (anchorLib) {
        store.upsertEdge({ from: nid, to: anchorLib, type: "PRODUCED_BY", qualifier: wp.sourceType, namespace: "creative", privacyScope: "public", source: "animation-stack", confidence: 1.0 });
      }
    }

    // Wire all ontology & cross-asset relationship edges (only when both endpoints exist)
    let edgeCount = 0;
    for (const e of analysis.edges) {
      if (hasNode(e.from) && hasNode(e.to)) {
        store.upsertEdge({
          from: e.from,
          to: e.to,
          type: e.type,
          namespace: "creative",
          privacyScope: "public",
          source: "animation-stack",
          confidence: e.type === "RETARGETS_TO" ? 0.75 : 1.0,
        });
        edgeCount += 1;
      }
    }

    // Refresh anchor library stats
    if (anchorLib) {
      const libNode = store.getNode(anchorLib);
      store.upsertNode({
        ...libNode,
        attrs: {
          ...(libNode.attrs || {}),
          animationSummary: analysis.summary,
          animationSources: analysis.sourceBreakdown,
          animationGapCount: analysis.coverageGaps.length,
        },
      });
    }

    return {
      ok: true,
      ...analysis.summary,
      linkedEdges: edgeCount,
      sourceBreakdown: analysis.sourceBreakdown,
    };
  },
  {
    namespace: "creative",
    description: "Ingests biomechanical animation families, moveset grammar graph, cel packs (Nano Banana / GLB toon-bake / premade 2D), Omni director studies, and BVH motion clips",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "b2e-engine",
  (store, ctx = {}) => {
    const repoRoot = ctx.repoRoot || path.resolve(__dirname, "..", "..");
    let b2e = null;
    try {
      b2e = require(path.join(repoRoot, "shared", "b2e-engine"));
    } catch {
      try {
        b2e = require("../b2e-engine");
      } catch {
        return { ok: false, skipped: true, reason: "shared/b2e-engine unavailable" };
      }
    }

    const surface = b2e.getApiSurface();
    const hasNode = (id) => Boolean(store.getNode && store.getNode(id));
    const libId = "shared_lib:b2e-engine";
    const existingLib = hasNode(libId) ? store.getNode(libId) : null;

    store.upsertNode({
      id: libId,
      type: "shared_lib",
      label: "b2e-engine",
      aliases: ["B2E Engine", "@pocket-cloud/b2e-engine", "shared/b2e-engine"],
      tags: ["shared_lib", "game-engine", "waymark-auth", "fixed-timestep", "webrtc", "drive-snapshots"],
      namespace: "infra",
      privacyScope: "public",
      source: "b2e-engine",
      attrs: {
        ...((existingLib && existingLib.attrs) || {}),
        libName: "b2e-engine",
        path: "shared/b2e-engine",
        engineName: surface.name,
        engineVersion: surface.version,
        apiVersion: surface.apiVersion,
        apiMajor: surface.apiMajor,
        capabilities: surface.capabilities,
        runtimeModules: surface.runtimeModules.map((m) => m.file),
        excludes: surface.excludes,
        skillPath: surface.docs.skill,
        apiDocPath: surface.docs.api,
        readmePath: surface.docs.readme,
        harnessCommand: "node shared/b2e-engine/harness/run-regression.js --json",
        cliCommands: [
          "./scripts/clusterctl b2e info --json",
          "./scripts/clusterctl b2e modules --json",
          "./scripts/clusterctl b2e scripts",
          "./scripts/clusterctl b2e verify --json",
        ],
        mcpTools: [
          "cluster_graph (query/neighbors/impact/run:b2e.info/sync)",
          "waymark (list_files/get_sheet/add_entry/update_entry)",
          "cluster_apps",
        ],
      },
    });

    const harnessToolId = "tool:b2e-engine-harness";
    store.upsertNode({
      id: harnessToolId,
      type: "tool",
      label: "B2E Engine Headless Regression Harness",
      aliases: ["b2e-harness", "b2e-verify", "clusterctl b2e verify"],
      tags: ["b2e-engine", "tool", "testing", "headless"],
      namespace: "infra",
      privacyScope: "public",
      source: "b2e-engine",
      attrs: {
        command: "./scripts/clusterctl b2e verify --json",
        scriptPath: "shared/b2e-engine/harness/run-regression.js",
        modulePath: "shared/b2e-engine/harness/headless-harness.js",
        suites: [
          "deterministic-fixed-timestep",
          "coop-cluster-and-interpolation",
          "drive-cold-storage-world-store",
          "runtime-hygiene-audit",
        ],
      },
    });
    store.upsertEdge({ from: harnessToolId, to: libId, type: "SERVES", namespace: "infra", privacyScope: "public", source: "b2e-engine", confidence: 1.0 });

    const guideTopicId = "topic:b2e-engine-guide";
    store.upsertNode({
      id: guideTopicId,
      type: "topic",
      label: "B2E Engine AI Developer Guide & Skill",
      aliases: ["pocket-cloud-b2e-engine", "b2e-engine-skill", "b2e-engine-api"],
      tags: ["b2e-engine", "skill", "docs", "mcp", "ai-ergonomics"],
      namespace: "infra",
      privacyScope: "public",
      source: "b2e-engine",
      attrs: {
        skillPath: surface.docs.skill,
        apiDocPath: surface.docs.api,
        readmePath: surface.docs.readme,
        apiVersion: surface.apiVersion,
        engineVersion: surface.version,
        excludes: surface.excludes,
      },
    });
    store.upsertEdge({ from: guideTopicId, to: libId, type: "ABOUT", namespace: "infra", privacyScope: "public", source: "b2e-engine", confidence: 1.0 });

    let linkedEdges = 2;
    for (const depId of ["shared_lib:cel-sheet", "shared_lib:paper-motion", "app:waymark"]) {
      if (hasNode(depId)) {
        store.upsertEdge({ from: libId, to: depId, type: "DEPENDS_ON", namespace: "infra", privacyScope: "public", source: "b2e-engine", confidence: 0.95 });
        linkedEdges += 1;
      }
    }
    for (const consumerId of ["app:blink-breaker", "app:video-studio"]) {
      if (hasNode(consumerId)) {
        store.upsertEdge({ from: consumerId, to: libId, type: "USES_LIB", namespace: "infra", privacyScope: "public", source: "b2e-engine", confidence: 1.0 });
        linkedEdges += 1;
      }
    }

    return {
      ok: true,
      engineVersion: surface.version,
      apiVersion: surface.apiVersion,
      moduleCount: surface.runtimeModules.length,
      linkedEdges,
    };
  },
  {
    namespace: "infra",
    description: "Indexes the decoupled B2E Engine public API, Waymark auth & Drive cold-storage capabilities, headless regression harness, and AI skill/docs",
    builtin: true,
  }
);

collectorRegistry.registerCollector(
  "capability-summaries",
  (store, ctx = {}) => {
    const capMod = require("./capability-summarizer");
    const cStore = createCodeStore(ctx.codeDbPath || null);
    const dStore = createDiscourseStore(ctx.discourseDbPath || null);
    const sq = store._sqliteStore || null;
    const storedMap = new Map();
    if (sq && typeof sq.listCapabilitySummaries === "function") {
      try {
        for (const rec of sq.listCapabilitySummaries()) {
          if (rec && rec.ownerId && rec.capabilityCard) {
            storedMap.set(rec.ownerId, rec.capabilityCard);
          }
        }
      } catch {}
    }
    const targetTypes = new Set(["app", "shared_lib", "integration"]);
    let attached = 0;
    let builtInline = 0;
    for (const node of Object.values((store.state && store.state.nodes) || {})) {
      if (!node || !targetTypes.has(node.type)) continue;
      let card = storedMap.get(node.id) || null;
      if (!card) {
        const factCard = capMod.buildStructuralFactCard(node.id, {
          store,
          codeStore: cStore.isAvailable() && fs.existsSync(cStore.dbPath) ? cStore : null,
          discourseStore: dStore.isAvailable() && fs.existsSync(dStore.dbPath) ? dStore : null,
          repoRoot: ctx.repoRoot || null,
        });
        card = {
          ownerId: factCard.ownerId,
          kind: factCard.kind,
          displayName: factCard.displayName,
          schemaVersion: 1,
          evidenceHash: factCard.evidenceHash,
          oneLiner: factCard.description || factCard.displayName,
          providesPrimitives: [],
          consumesNeeds: [],
          transports: factCard.transports,
          surfaces: factCard.surfaces,
          artifactsProduced: factCard.artifactsProduced,
        };
        const curated = capMod.CURATED_OWNER_PROFILES[node.id];
        if (curated) {
          card.oneLiner = curated.oneLiner;
          card.providesPrimitives = curated.providesPrimitives;
          card.consumesNeeds = curated.consumesNeeds;
        }
        builtInline += 1;
      }
      node.attrs = {
        ...(node.attrs || {}),
        capabilitySummary: {
          oneLiner: card.oneLiner,
          providesPrimitives: card.providesPrimitives || [],
          consumesNeeds: card.consumesNeeds || [],
          transports: card.transports || [],
          surfaces: card.surfaces || [],
          artifactsProduced: card.artifactsProduced || [],
          evidenceHash: card.evidenceHash || "",
        },
      };
      attached += 1;
    }
    return { ok: true, attached, builtInline };
  },
  {
    namespace: "infra",
    description: "Attaches normalized Layer-2 Capability Cards onto app, shared_lib, and integration nodes",
    builtin: true,
  }
);

module.exports = {
  createCollectorRegistry,
  collectorRegistry,
};
