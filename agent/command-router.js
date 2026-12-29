"use strict";

const fs = require("fs");
const path = require("path");
const { loadShared } = require("./shared-loader");

const {
  TOPIC_ROOT,
  capabilityFilter,
  auditEventTopic,
  makeCommandId,
  normalizeActionDef,
  validateManifest,
  normalizeCommandEnvelope,
  validateParams,
  formatCommandReply,
  evaluateCommandPolicy,
} = loadShared("command-bus");

const { createEventEnvelope } = loadShared("event-bus");

let kgModule = null;
try {
  kgModule = loadShared("knowledge-graph");
} catch {}

const MAX_HISTORY = 200;
const IDEMPOTENCY_TTL_MS = 60 * 1000;
const KG_CACHE_TTL_MS = 15 * 1000;

function normalizeMatchText(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function createCommandRouter({
  bus = null,
  voiceLights = null,
  contextStore = null,
  clusterToken = "",
  port = 8080,
  nodeId = "cluster-agent",
  getOverview = null,
  fetchFn = null,
  kgPath = null,
  log = () => {},
} = {}) {
  const doFetch = fetchFn || global.fetch;
  const providers = new Map(); // `${app}:${instanceId}` -> { key, app, instanceId, manifest, online, updatedAt }
  const localHandlers = new Map(); // actionId -> { def, handler }
  const history = [];
  const idempotencyCache = new Map();
  const sseListeners = new Set();

  let kgCache = { ts: 0, groups: [], builtinActions: [] };

  function registerLocalAction(actionSpec) {
    const def = normalizeActionDef(actionSpec);
    if (typeof actionSpec.handler !== "function") return;
    localHandlers.set(def.id, { def, handler: actionSpec.handler });
  }

  // Built-in local cluster-agent capabilities
  registerLocalAction({
    id: "cluster.overview.get",
    domain: "cluster",
    scope: "fleet",
    action: "overview",
    title: "Get cluster overview",
    description: "Fetch live cluster nodes, services, and health overview from cluster-agent",
    safetyLevel: "safe",
    privacyMin: "private",
    supportsDryRun: true,
    aliases: ["cluster overview", "cluster status", "fleet status"],
    paramsSchema: { type: "object", properties: {} },
    handler: async () => {
      if (typeof getOverview !== "function") {
        return { ok: false, error: "Overview provider unavailable" };
      }
      const ov = await getOverview();
      return {
        ok: true,
        summary: `Cluster overview: ${(ov && Array.isArray(ov.nodes) ? ov.nodes.length : 0)} node(s).`,
        result: ov,
      };
    },
  });

  if (voiceLights) {
    registerLocalAction({
      id: "home.voice.intent",
      domain: "home",
      scope: "voice",
      action: "intent",
      title: "Execute deterministic smart-home voice intent",
      description: "Parse and execute lighting or door-lock voice intents via Home Hub",
      safetyLevel: "safe",
      privacyMin: "household",
      supportsDryRun: true,
      aliases: ["voice light command", "voice lock command"],
      paramsSchema: {
        type: "object",
        required: ["text"],
        properties: {
          text: { type: "string", minLength: 1 },
          target: { type: "string" },
          state: { type: "string" },
        },
      },
      handler: async (params) => {
        const text = String(params.text || "").trim();
        const fastCmd = params.parsed || voiceLights.parseVoiceLightCommand(text);
        if (!fastCmd) {
          return { ok: false, matched: false, error: `No voice lighting/lock intent matched '${text}'` };
        }
        const execRes = await voiceLights.executeVoiceLightCommand(fastCmd, {
          baseUrl: `http://127.0.0.1:${port}/home-hub`,
          token: clusterToken,
        });
        return {
          ...execRes,
          matched: true,
          fastPath: true,
          transcript: text,
          result: execRes,
        };
      },
    });
  }

  function loadKgMetadata() {
    const now = Date.now();
    if (now - kgCache.ts < KG_CACHE_TTL_MS) return kgCache;

    const builtinActions = kgModule && Array.isArray(kgModule.BUILTIN_ACTIONS)
      ? kgModule.BUILTIN_ACTIONS
      : [];
    const groups = [];
    const resolvedKgPath = kgPath || path.resolve(__dirname, "..", ".cluster", "knowledge-graph.json");

    try {
      if (fs.existsSync(resolvedKgPath)) {
        const raw = JSON.parse(fs.readFileSync(resolvedKgPath, "utf8"));
        const nodes = raw && raw.nodes && typeof raw.nodes === "object" ? Object.values(raw.nodes) : [];
        for (const n of nodes) {
          if (!n || n.type !== "device_group") continue;
          const attrs = n.attrs && typeof n.attrs === "object" ? n.attrs : {};
          groups.push({
            id: n.id,
            slug: String(n.id || "").replace(/^device_group:/, ""),
            label: n.label || n.id,
            summary: n.summary || "",
            roomId: attrs.roomId || null,
            aliases: Array.isArray(n.aliases) ? n.aliases : [],
            members: Array.isArray(attrs.members) ? attrs.members : [],
            z2mTargets: Array.isArray(attrs.z2mTargets) ? attrs.z2mTargets : [],
            haEntities: Array.isArray(attrs.haEntities) ? attrs.haEntities : [],
            bleTargets: Array.isArray(attrs.bleTargets) ? attrs.bleTargets : [],
            tuyaTargets: Array.isArray(attrs.tuyaTargets) ? attrs.tuyaTargets : [],
          });
        }
      }
    } catch {}

    kgCache = { ts: now, groups, builtinActions };
    return kgCache;
  }

  function emitSse(eventType, data) {
    if (!sseListeners.size) return;
    for (const listener of Array.from(sseListeners)) {
      try {
        listener.write(eventType, data);
      } catch {
        sseListeners.delete(listener);
      }
    }
  }

  function recordHistory(entry) {
    history.unshift(entry);
    if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
    emitSse("command", entry);
  }

  function publishCommandAudit(envelope, reply, providerInfo = null) {
    if (!bus || typeof bus.publish !== "function") return;
    try {
      const surface = (envelope.source && envelope.source.surface) || "unknown";
      const evt = createEventEnvelope({
        app: (providerInfo && providerInfo.app) || "cluster-agent",
        instanceId: (providerInfo && providerInfo.instanceId) || nodeId,
        nodeId,
        domain: envelope.domain || "command",
        type: "command",
        actor: (envelope.source && envelope.source.actor) || "system",
        roomId: (envelope.source && envelope.source.roomId) || null,
        targetId: envelope.actionId,
        summary: reply.summary || `${envelope.actionId} (${reply.status})`,
        data: {
          cmdId: envelope.cmdId,
          correlationId: envelope.correlationId,
          actionId: envelope.actionId,
          domain: envelope.domain,
          scope: envelope.scope,
          action: envelope.action,
          surface,
          ok: reply.ok,
          status: reply.status,
          latencyMs: reply.latencyMs,
          dryRun: Boolean(envelope.options && envelope.options.dryRun),
          requiresConfirmation: Boolean(reply.requiresConfirmation),
          policyDenied: Boolean(reply.policyDenied),
        },
      });
      bus.publish(auditEventTopic(surface, envelope.domain), evt, { retain: false, qos: 0 });
    } catch {}
  }

  function handleManifestMessage(topic, payload) {
    const parts = String(topic || "").split("/");
    // pocketcloud/v1/capabilities/<app>/<instanceId>
    if (parts.length < 5) return;
    const app = parts[3];
    const instanceId = parts.slice(4).join("/");
    const key = `${app}:${instanceId}`;

    if (!payload || typeof payload !== "object" || payload.status === "offline") {
      const existing = providers.get(key);
      if (existing) {
        existing.online = false;
        existing.updatedAt = Date.now();
        emitSse("catalog_update", { key, app, instanceId, online: false });
      }
      return;
    }

    const checked = validateManifest({ app, instanceId, ...payload });
    if (!checked.valid) {
      log(`[command-router] ignoring invalid manifest from ${key}: ${checked.errors.join("; ")}`);
      return;
    }

    providers.set(key, {
      key,
      app: checked.manifest.app,
      instanceId: checked.manifest.instanceId,
      manifest: checked.manifest,
      online: checked.manifest.status !== "offline",
      updatedAt: Date.now(),
    });
    emitSse("catalog_update", {
      key,
      app: checked.manifest.app,
      instanceId: checked.manifest.instanceId,
      online: checked.manifest.status !== "offline",
      actionCount: checked.manifest.actions.length,
    });
  }

  function handleAppStatusMessage(topic, payload) {
    const parts = String(topic || "").split("/");
    if (parts.length < 6) return;
    const app = parts[3];
    const instanceId = parts[4];
    const key = `${app}:${instanceId}`;
    const existing = providers.get(key);
    if (existing && payload && payload.status === "offline") {
      existing.online = false;
      existing.updatedAt = Date.now();
      emitSse("catalog_update", { key, app, instanceId, online: false });
    }
  }

  if (bus && typeof bus.subscribe === "function") {
    bus.subscribe(capabilityFilter(), (msg) => {
      handleManifestMessage(msg.topic, msg.json);
    });
    bus.subscribe(`${TOPIC_ROOT}/apps/+/+/status`, (msg) => {
      handleAppStatusMessage(msg.topic, msg.json);
    });
  }

  function findProviderAction(actionId) {
    // Prefer online MQTT providers first
    for (const p of providers.values()) {
      if (!p.online) continue;
      const hit = p.manifest.actions.find((a) => a.id === actionId);
      if (hit) return { actionDef: hit, provider: p, isLocal: false };
    }
    if (localHandlers.has(actionId)) {
      const loc = localHandlers.get(actionId);
      return { actionDef: loc.def, provider: { app: "cluster-agent", instanceId: nodeId, online: true }, isLocal: true, localEntry: loc };
    }
    for (const p of providers.values()) {
      const hit = p.manifest.actions.find((a) => a.id === actionId);
      if (hit) return { actionDef: hit, provider: p, isLocal: false };
    }
    return null;
  }

  function getCatalog({ domain = "", surface = "", q = "" } = {}) {
    const cleanDomain = String(domain || "").trim().toLowerCase();
    const cleanSurface = String(surface || "").trim().toLowerCase();
    const needle = String(q || "").trim().toLowerCase();
    const kg = loadKgMetadata();

    const byActionId = new Map();

    for (const p of providers.values()) {
      for (const act of p.manifest.actions) {
        if (!byActionId.has(act.id) || (p.online && !byActionId.get(act.id).online)) {
          byActionId.set(act.id, {
            ...act,
            provider: {
              app: p.app,
              instanceId: p.instanceId,
              version: p.manifest.version,
              httpBaseUrl: p.manifest.httpBaseUrl,
            },
            online: p.online,
            sourceType: "mqtt_manifest",
          });
        }
      }
    }

    for (const [id, loc] of localHandlers.entries()) {
      if (!byActionId.has(id)) {
        byActionId.set(id, {
          ...loc.def,
          provider: { app: "cluster-agent", instanceId: nodeId, version: "local", httpBaseUrl: null },
          online: true,
          sourceType: "local",
        });
      }
    }

    for (const b of kg.builtinActions) {
      if (!b || !b.id || byActionId.has(b.id)) continue;
      const def = normalizeActionDef({
        id: b.id,
        title: b.title || b.id,
        description: b.description || "",
        safetyLevel: b.safetyLevel || "safe",
        privacyMin: b.privacyMin || "private",
        aliases: b.phrases || [],
        paramsSchema: b.paramsSchema || { type: "object", properties: {} },
      });
      byActionId.set(def.id, {
        ...def,
        provider: { app: "knowledge-graph", instanceId: "builtin", version: "1.0.0", httpBaseUrl: null },
        online: true,
        sourceType: "knowledge_graph",
      });
    }

    let actions = Array.from(byActionId.values());
    if (cleanDomain) {
      actions = actions.filter((a) => String(a.domain || "").toLowerCase() === cleanDomain);
    }
    if (cleanSurface) {
      actions = actions.filter((a) => {
        const check = evaluateCommandPolicy({
          envelope: normalizeCommandEnvelope({ actionId: a.id, source: { surface: cleanSurface } }, a),
          actionDef: a,
        });
        return !check.policyDenied;
      });
    }
    if (needle) {
      actions = actions.filter((a) => {
        const hay = [a.id, a.title, a.description, ...(a.aliases || [])].join(" ").toLowerCase();
        return hay.includes(needle);
      });
    }

    const groups = kg.groups.filter((g) => {
      if (!needle) return true;
      const hay = [g.id, g.slug, g.label, g.summary, ...(g.aliases || [])].join(" ").toLowerCase();
      return hay.includes(needle);
    });

    const providerSummary = Array.from(providers.values()).map((p) => ({
      key: p.key,
      app: p.app,
      instanceId: p.instanceId,
      version: p.manifest.version,
      httpBaseUrl: p.manifest.httpBaseUrl,
      domains: p.manifest.domains,
      online: p.online,
      actionCount: p.manifest.actions.length,
      updatedAt: new Date(p.updatedAt).toISOString(),
    }));

    return {
      ok: true,
      nodeId,
      providers: providerSummary,
      actions,
      groups,
      count: actions.length,
    };
  }

  function matchGroupInIntent(intentText, groups) {
    const norm = normalizeMatchText(intentText);
    if (!norm || !groups.length) return null;
    for (const g of groups) {
      const candidates = [g.label, g.slug.replace(/_/g, " "), ...(g.aliases || [])]
        .map(normalizeMatchText)
        .filter((s) => s.length >= 3);
      if (candidates.some((c) => norm.includes(c))) {
        return g;
      }
    }
    return null;
  }

  function extractLightParamsFromText(intentText) {
    const low = String(intentText || "").toLowerCase();
    const params = {};
    if (/\b(turn\s+off|switch\s+off|shut\s+off|off)\b/.test(low)) params.state = "OFF";
    else if (/\b(turn\s+on|switch\s+on|on)\b/.test(low)) params.state = "ON";
    else if (/\btoggle\b/.test(low)) params.state = "TOGGLE";

    const pctMatch = low.match(/\b(\d{1,3})\s*(?:%|percent)\b/);
    if (pctMatch) {
      const pct = Math.max(0, Math.min(100, parseInt(pctMatch[1], 10)));
      params.brightnessPct = pct;
      params.brightness = Math.round((pct / 100) * 254);
    }
    return params;
  }

  function enrichGroupParams(params = {}, kgGroups = []) {
    const out = { ...params };
    const needle = normalizeMatchText(out.group || out.groupId || out.target || "");
    if (!needle) return out;
    const match = kgGroups.find((g) => {
      const names = [g.id, g.slug, g.label, ...(g.aliases || [])].map(normalizeMatchText);
      return names.includes(needle);
    });
    if (match) {
      out.group = match.slug;
      out.groupId = match.id;
      out.label = out.label || match.label;
      if (!out.z2mTargets && match.z2mTargets.length) out.z2mTargets = match.z2mTargets;
      if (!out.haEntities && match.haEntities.length) out.haEntities = match.haEntities;
      if (!out.bleTargets && match.bleTargets.length) out.bleTargets = match.bleTargets;
      if (!out.tuyaTargets && match.tuyaTargets.length) out.tuyaTargets = match.tuyaTargets;
      if (!out.members && match.members.length) out.members = match.members;
    }
    return out;
  }

  function resolve({ actionId = null, intent = null, params = {}, source = null, options = {} } = {}) {
    const kg = loadKgMetadata();
    const rawParams = params && typeof params === "object" ? { ...params } : {};
    let resolved = null;
    let finalParams = rawParams;
    let voiceFastCmd = null;

    if (actionId) {
      resolved = findProviderAction(String(actionId).trim());
      if (String(actionId).trim() === "home.group.control") {
        finalParams = enrichGroupParams(finalParams, kg.groups);
      }
    } else if (intent) {
      const intentText = String(intent).trim();

      // 1. Check KG device_group match when home.group.control provider exists or group explicitly targeted
      const groupHit = matchGroupInIntent(intentText, kg.groups);
      if (groupHit && findProviderAction("home.group.control")) {
        resolved = findProviderAction("home.group.control");
        finalParams = enrichGroupParams(
          {
            group: groupHit.slug,
            ...extractLightParamsFromText(intentText),
            ...rawParams,
          },
          kg.groups
        );
      }

      // 2. Check voiceLights deterministic parser
      if (!resolved && voiceLights && typeof voiceLights.parseVoiceLightCommand === "function") {
        voiceFastCmd = voiceLights.parseVoiceLightCommand(intentText);
        if (voiceFastCmd) {
          resolved = findProviderAction("home.voice.intent");
          finalParams = {
            text: intentText,
            target: voiceFastCmd.targetId || voiceFastCmd.label || "",
            state: voiceFastCmd.state || "ON",
            parsed: voiceFastCmd,
            ...rawParams,
          };
        }
      }

      // 3. Match provider action aliases/titles deterministically (prefer longest matching alias)
      if (!resolved) {
        const normIntent = normalizeMatchText(intentText);
        const cat = getCatalog({});
        let bestAct = null;
        let bestAlias = "";
        for (const act of cat.actions) {
          const aliases = [act.id, act.title, ...(act.aliases || [])].map(normalizeMatchText).filter(Boolean);
          for (const al of aliases) {
            if (normIntent === al || normIntent.includes(al)) {
              if (al.length > bestAlias.length) {
                bestAlias = al;
                bestAct = act;
              }
            }
          }
        }
        if (bestAct) {
          resolved = findProviderAction(bestAct.id);
          const hasQueryProp = Boolean(
            resolved &&
              resolved.actionDef &&
              resolved.actionDef.paramsSchema &&
              resolved.actionDef.paramsSchema.properties &&
              resolved.actionDef.paramsSchema.properties.query
          );
          if (hasQueryProp && !finalParams.query && bestAlias) {
            const aliasPattern = bestAlias
              .split(/\s+/)
              .map((tok) => tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
              .join("\\s+");
            const stripped = intentText
              .replace(new RegExp(aliasPattern, "i"), " ")
              .replace(/^\s*(?:of|for|about|named|called|titled)\s+/i, "")
              .replace(/\s+/g, " ")
              .trim();
            if (stripped) {
              finalParams.query = stripped;
            }
          }
        }
      }
    }

    if (!resolved) {
      return {
        ok: true,
        matched: false,
        actionId: actionId || null,
        intent: intent || null,
      };
    }

    const { actionDef, provider, isLocal, localEntry } = resolved;
    const envelope = normalizeCommandEnvelope(
      {
        actionId: actionDef.id,
        domain: actionDef.domain,
        scope: actionDef.scope,
        action: actionDef.action,
        params: finalParams,
        source,
        options,
      },
      actionDef
    );
    const paramCheck = validateParams(envelope.params, actionDef.paramsSchema);
    envelope.params = paramCheck.params;
    const policy = evaluateCommandPolicy({ envelope, actionDef });

    return {
      ok: true,
      matched: true,
      actionDef,
      provider: provider
        ? {
            app: provider.app,
            instanceId: provider.instanceId,
            online: Boolean(provider.online),
            httpBaseUrl: provider.manifest ? provider.manifest.httpBaseUrl : null,
          }
        : null,
      isLocal: Boolean(isLocal),
      localEntry,
      envelope,
      paramCheck,
      policy,
      requiresConfirmation: policy.requiresConfirmation,
      policyDenied: policy.policyDenied,
      warning: policy.warning,
      voiceFastCmd,
    };
  }

  async function executeViaHttpFallback(provider, envelope) {
    const httpBase = provider && provider.manifest && provider.manifest.httpBaseUrl;
    if (!httpBase || typeof doFetch !== "function") {
      return null;
    }
    const headers = { "Content-Type": "application/json" };
    if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
    const res = await doFetch(`${httpBase.replace(/\/+$/, "")}/api/cmd/execute`, {
      method: "POST",
      headers,
      body: JSON.stringify(envelope),
      signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(envelope.options.timeoutMs) : undefined,
    });
    const data = await res.json().catch(() => null);
    return { statusCode: res.status || 200, reply: data };
  }

  async function dispatchSingle(body = {}) {
    const startedAt = Date.now();
    const idempKey =
      (body.options && body.options.idempotencyKey) ||
      body.idempotencyKey ||
      null;

    if (idempKey && idempotencyCache.has(idempKey)) {
      const cached = idempotencyCache.get(idempKey);
      if (cached.expiresAt > Date.now()) {
        return {
          statusCode: cached.statusCode,
          reply: { ...cached.reply, deduplicated: true },
        };
      }
      idempotencyCache.delete(idempKey);
    }

    const resInfo = resolve(body);
    if (!resInfo.matched) {
      const env = normalizeCommandEnvelope(body);
      const reply = formatCommandReply({
        ok: false,
        cmdId: env.cmdId,
        correlationId: env.correlationId,
        actionId: body.actionId || null,
        status: "not_found",
        latencyMs: Date.now() - startedAt,
        error: body.actionId
          ? `Action '${body.actionId}' not found in command catalog`
          : `No capability matched intent '${body.intent || ""}'`,
      });
      return { statusCode: 404, reply };
    }

    const { actionDef, provider, isLocal, localEntry, envelope, paramCheck, policy } = resInfo;

    if (!paramCheck.valid) {
      const reply = formatCommandReply({
        ok: false,
        cmdId: envelope.cmdId,
        correlationId: envelope.correlationId,
        actionId: actionDef.id,
        status: "invalid_params",
        provider: provider ? { app: provider.app, instanceId: provider.instanceId } : null,
        latencyMs: Date.now() - startedAt,
        error: paramCheck.errors.join("; "),
      });
      return { statusCode: 400, reply };
    }

    if (!policy.allowed) {
      const reply = formatCommandReply({
        ok: false,
        cmdId: envelope.cmdId,
        correlationId: envelope.correlationId,
        actionId: actionDef.id,
        requiresConfirmation: policy.requiresConfirmation,
        policyDenied: policy.policyDenied,
        warning: policy.warning,
        summary: policy.warning || policy.reason,
        error: policy.reason,
        provider: provider ? { app: provider.app, instanceId: provider.instanceId } : null,
        latencyMs: Date.now() - startedAt,
      });
      recordHistory({
        ts: new Date().toISOString(),
        cmdId: envelope.cmdId,
        actionId: actionDef.id,
        surface: envelope.source.surface,
        provider: provider ? provider.app : "cluster-agent",
        ok: false,
        status: reply.status,
        latencyMs: reply.latencyMs,
      });
      publishCommandAudit(envelope, reply, provider);
      return { statusCode: policy.statusCode || 403, reply };
    }

    if (envelope.options.dryRun && actionDef.supportsDryRun) {
      const reply = formatCommandReply({
        ok: true,
        cmdId: envelope.cmdId,
        correlationId: envelope.correlationId,
        actionId: actionDef.id,
        status: "dry_run",
        summary: `Dry run validated ${actionDef.id}`,
        result: { dryRun: true, actionId: actionDef.id, params: envelope.params, voiceFastCmd: resInfo.voiceFastCmd || null },
        provider: provider ? { app: provider.app, instanceId: provider.instanceId } : null,
        latencyMs: Date.now() - startedAt,
      });
      return { statusCode: 200, reply };
    }

    let statusCode = 200;
    let reply = null;

    // 1. In-process local handler on cluster-agent
    if (isLocal && localEntry && typeof localEntry.handler === "function") {
      try {
        const out = await localEntry.handler(envelope.params, { envelope, actionDef });
        const outObj = out && typeof out === "object" ? out : { value: out };
        const ok = outObj.ok !== undefined ? Boolean(outObj.ok) : true;
        statusCode = outObj.statusCode || (ok ? 200 : 502);
        reply = formatCommandReply({
          ok,
          cmdId: envelope.cmdId,
          correlationId: envelope.correlationId,
          actionId: actionDef.id,
          summary: outObj.summary || `${actionDef.title} ${ok ? "succeeded" : "failed"}`,
          result: outObj.result !== undefined ? outObj.result : outObj,
          provider: { app: "cluster-agent", instanceId: nodeId },
          latencyMs: Date.now() - startedAt,
          error: outObj.error || (ok ? null : "Local handler failed"),
        });
        publishCommandAudit(envelope, reply, { app: "cluster-agent", instanceId: nodeId });
      } catch (err) {
        statusCode = 500;
        reply = formatCommandReply({
          ok: false,
          cmdId: envelope.cmdId,
          correlationId: envelope.correlationId,
          actionId: actionDef.id,
          provider: { app: "cluster-agent", instanceId: nodeId },
          latencyMs: Date.now() - startedAt,
          error: err && err.message ? err.message : String(err),
        });
        publishCommandAudit(envelope, reply, { app: "cluster-agent", instanceId: nodeId });
      }
    } else {
      // 2. MQTT RPC via bus.sendCommand
      const busSnap = bus && typeof bus.getSnapshot === "function" ? bus.getSnapshot() : { connected: false };
      if (bus && typeof bus.sendCommand === "function" && busSnap.connected && provider && provider.online) {
        try {
          const rpcReply = await bus.sendCommand(actionDef.domain, actionDef.scope, actionDef.action, envelope.params, {
            waitForReply: true,
            timeoutMs: envelope.options.timeoutMs,
            envelope,
          });
          if (rpcReply && typeof rpcReply === "object" && rpcReply.v === 1 && "ok" in rpcReply) {
            reply = formatCommandReply({ ...rpcReply, latencyMs: rpcReply.latencyMs || Date.now() - startedAt });
          } else {
            const ok = !(rpcReply && rpcReply.ok === false);
            reply = formatCommandReply({
              ok,
              cmdId: envelope.cmdId,
              correlationId: envelope.correlationId,
              actionId: actionDef.id,
              result: rpcReply && rpcReply.result !== undefined ? rpcReply.result : rpcReply,
              summary: (rpcReply && rpcReply.summary) || `${actionDef.title} ${ok ? "completed" : "failed"}`,
              provider: { app: provider.app, instanceId: provider.instanceId },
              latencyMs: Date.now() - startedAt,
              error: rpcReply && rpcReply.error ? rpcReply.error : null,
            });
          }
          statusCode = reply.requiresConfirmation ? 409 : reply.policyDenied ? 403 : reply.ok ? 200 : 502;
        } catch (err) {
          log(`[command-router] MQTT RPC fallback for ${actionDef.id}: ${err.message}`);
        }
      }

      // 3. Direct HTTP fallback to provider /api/cmd/execute
      if (!reply && provider && provider.httpBaseUrl) {
        try {
          const fullProvider = providers.get(`${provider.app}:${provider.instanceId}`) || { manifest: provider };
          const httpRes = await executeViaHttpFallback(fullProvider, envelope);
          if (httpRes && httpRes.reply) {
            reply = formatCommandReply({
              ...httpRes.reply,
              cmdId: httpRes.reply.cmdId || envelope.cmdId,
              actionId: httpRes.reply.actionId || actionDef.id,
              latencyMs: httpRes.reply.latencyMs || Date.now() - startedAt,
            });
            statusCode = httpRes.statusCode;
          }
        } catch (err) {
          statusCode = 502;
          reply = formatCommandReply({
            ok: false,
            cmdId: envelope.cmdId,
            correlationId: envelope.correlationId,
            actionId: actionDef.id,
            provider: { app: provider.app, instanceId: provider.instanceId },
            latencyMs: Date.now() - startedAt,
            error: `HTTP fallback failed: ${err.message}`,
          });
        }
      }

      if (!reply) {
        statusCode = 503;
        reply = formatCommandReply({
          ok: false,
          cmdId: envelope.cmdId,
          correlationId: envelope.correlationId,
          actionId: actionDef.id,
          provider: provider ? { app: provider.app, instanceId: provider.instanceId } : null,
          latencyMs: Date.now() - startedAt,
          error: `Provider '${provider ? provider.app : "unknown"}' is unreachable via MQTT and HTTP`,
        });
      }
    }

    recordHistory({
      ts: new Date().toISOString(),
      cmdId: envelope.cmdId,
      actionId: actionDef.id,
      domain: actionDef.domain,
      surface: envelope.source.surface,
      provider: (reply.provider && reply.provider.app) || (provider && provider.app) || "cluster-agent",
      ok: reply.ok,
      status: reply.status,
      summary: reply.summary,
      latencyMs: reply.latencyMs,
    });

    if (idempKey && statusCode < 500) {
      idempotencyCache.set(idempKey, {
        expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
        statusCode,
        reply,
      });
      if (idempotencyCache.size > 500) {
        const now = Date.now();
        for (const [k, v] of idempotencyCache.entries()) {
          if (v.expiresAt <= now) idempotencyCache.delete(k);
        }
      }
    }

    return { statusCode, reply };
  }

  async function dispatch(body = {}) {
    if (body && Array.isArray(body.batch)) {
      const startedAt = Date.now();
      const seq = Boolean(body.sequential);
      const items = body.batch;
      const results = [];
      if (seq) {
        for (const item of items) {
          const merged = {
            ...item,
            source: item.source || body.source,
            options: { ...(body.options || {}), ...(item.options || {}) },
          };
          results.push(await dispatchSingle(merged));
        }
      } else {
        const out = await Promise.all(
          items.map((item) =>
            dispatchSingle({
              ...item,
              source: item.source || body.source,
              options: { ...(body.options || {}), ...(item.options || {}) },
            })
          )
        );
        results.push(...out);
      }
      const allOk = results.every((r) => r && r.reply && r.reply.ok);
      const anyConfirm = results.find((r) => r && r.reply && r.reply.requiresConfirmation);
      const anyDenied = results.find((r) => r && r.reply && r.reply.policyDenied);
      const statusCode = anyDenied ? 403 : anyConfirm ? 409 : allOk ? 200 : 207;
      return {
        statusCode,
        reply: {
          v: 1,
          ok: allOk,
          batch: true,
          sequential: seq,
          count: results.length,
          succeeded: results.filter((r) => r.reply && r.reply.ok).length,
          latencyMs: Date.now() - startedAt,
          results: results.map((r) => r.reply),
          summary: `${results.filter((r) => r.reply && r.reply.ok).length}/${results.length} commands succeeded.`,
        },
      };
    }
    return dispatchSingle(body);
  }

  function getHistory({ limit = 50, domain = "", surface = "" } = {}) {
    const cleanDomain = String(domain || "").trim().toLowerCase();
    const cleanSurface = String(surface || "").trim().toLowerCase();
    const max = Math.max(1, Math.min(MAX_HISTORY, parseInt(limit, 10) || 50));
    return history
      .filter((h) => {
        if (cleanDomain && String(h.domain || "").toLowerCase() !== cleanDomain) return false;
        if (cleanSurface && String(h.surface || "").toLowerCase() !== cleanSurface) return false;
        return true;
      })
      .slice(0, max);
  }

  function attachSseStream(req, res) {
    if (res.socket && typeof res.socket.setTimeout === "function") {
      res.socket.setTimeout(0);
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const write = (eventType, data) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    write("catalog", getCatalog({}));

    const listener = { write };
    sseListeners.add(listener);

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(heartbeat);
        sseListeners.delete(listener);
        return;
      }
      res.write(": keepalive\n\n");
    }, 15000);
    if (heartbeat.unref) heartbeat.unref();

    req.on("close", () => {
      clearInterval(heartbeat);
      sseListeners.delete(listener);
    });
    return true;
  }

  return {
    registerLocalAction,
    handleManifestMessage,
    handleAppStatusMessage,
    getCatalog,
    resolve,
    dispatch,
    getHistory,
    attachSseStream,
    contextStore,
    makeCommandId,
  };
}

module.exports = {
  createCommandRouter,
};
