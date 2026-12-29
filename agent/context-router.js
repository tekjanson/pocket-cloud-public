"use strict";

const { loadShared } = require("./shared-loader");
const { resolveModelTier } = loadShared("agent-harness");
const {
  AI_MQTT_TOPICS,
  makeId,
  normalizeEnvelope,
  normalizeHandoffRequest,
  formatRouterEvent,
  compileRoutedPrompt,
  buildHandoffCapsule,
  formatOutputForSurface,
} = loadShared("context-router");

const MAX_ROUTER_RUNS = 100;

function createContextRouter({
  nodeId = "cluster-agent",
  port = 8080,
  clusterToken = "",
  agyCore,
  contextStore,
  warmPool = null,
  voiceLights = null,
  commandRouter = null,
  transcribeWithWhisper = null,
  pcm16ToWavBuffer = null,
  computePcm16Stats = null,
  bus = null,
  fetchFn = null,
  getClusterContext = null,
  ollamaUrl = process.env.OLLAMA_URL || "http://127.0.0.1:11434",
  paperCasterUrl = process.env.PAPER_CASTER_URL || "http://127.0.0.1:4000/paper-caster",
  soundCasterUrl = process.env.SOUND_CASTER_URL || "http://127.0.0.1:3600/sound-caster",
  evenCasterUrl = process.env.EVEN_CASTER_URL || "http://127.0.0.1:4100/even-caster",
  log = console.log,
} = {}) {
  const doFetch = fetchFn || global.fetch;
  const routerRuns = new Map();
  const agyRunMeta = new Map();

  function pruneRouterRuns() {
    if (routerRuns.size <= MAX_ROUTER_RUNS) return;
    for (const [k, r] of routerRuns.entries()) {
      if (routerRuns.size <= MAX_ROUTER_RUNS) break;
      if (r && r.status !== "running") routerRuns.delete(k);
    }
  }

  function makeLocalHeaders(extra = {}) {
    const headers = { ...extra };
    if (clusterToken) headers["X-Cluster-Token"] = clusterToken;
    return headers;
  }

  function publishMqttThreadEvent(threadId, eventType, fields = {}) {
    if (!bus || typeof bus.publish !== "function" || !threadId) return;
    try {
      bus.publish(
        AI_MQTT_TOPICS.threadEvents(threadId),
        {
          v: 1,
          type: eventType,
          threadId,
          ts: new Date().toISOString(),
          ...fields,
        },
        { retain: false, qos: 0 }
      );
    } catch {}
  }

  function publishActiveThreadState(thread) {
    if (!bus || typeof bus.publish !== "function") return;
    try {
      bus.publish(
        AI_MQTT_TOPICS.activeThread,
        thread
          ? {
              v: 1,
              threadId: thread.threadId,
              sessionId: thread.primaryAgySessionId || null,
              title: thread.title,
              workspace: thread.workspace,
              activeSurface: thread.activeSurface || null,
              updatedAt: thread.updatedAt || new Date().toISOString(),
            }
          : { v: 1, threadId: null, updatedAt: new Date().toISOString() },
        { retain: true, qos: 0 }
      );
    } catch {}
  }

  function emitRouterRunEvent(run, eventObj) {
    if (!run) return;
    const ev = formatRouterEvent(eventObj.type, eventObj);
    if (
      (ev.type === "delta" || ev.type === "thinking") &&
      typeof ev.text === "string" &&
      run.events.length > 0 &&
      run.events[run.events.length - 1].type === ev.type
    ) {
      run.events[run.events.length - 1].text += ev.text;
    } else {
      run.events.push(ev);
    }
    for (const listener of run.listeners) {
      try {
        listener.write(ev);
      } catch {}
    }
  }

  function closeRouterRunListeners(run) {
    if (!run) return;
    for (const listener of Array.from(run.listeners)) {
      try {
        listener.end();
      } catch {}
    }
    run.listeners.clear();
  }

  function attachSseStream(req, res, runId) {
    const run = routerRuns.get(runId);
    if (!run) {
      return agyCore && typeof agyCore.attachSseStream === "function"
        ? agyCore.attachSseStream(req, res, runId)
        : false;
    }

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
    const run = routerRuns.get(runId);
    if (run) {
      if (run.status !== "running") {
        return { ok: true, runId, status: run.status, alreadyFinished: true };
      }
      run.cancelled = true;
      if (run.abortController) {
        try { run.abortController.abort(new Error("Cancelled")); } catch {}
      }
      if (run.warmKey && warmPool) {
        warmPool.cancelTurn(run.warmKey);
      }
      run.status = "cancelled";
      emitRouterRunEvent(run, { type: "cancelled", runId, threadId: run.threadId });
      closeRouterRunListeners(run);
      return { ok: true, runId, status: "cancelled" };
    }
    if (agyCore && typeof agyCore.cancelRun === "function") {
      return agyCore.cancelRun(runId);
    }
    return { ok: false, notFound: true };
  }

  async function fetchKgContext(envelope, thread) {
    if (!envelope.context.kg.enabled || envelope.context.kg.tokenBudget <= 0 || typeof doFetch !== "function") {
      return { kgContext: "", kgOverview: "" };
    }
    const queryText = String(envelope.input.text || "").trim();
    if (!queryText) return { kgContext: "", kgOverview: "" };

    const privacyMax = envelope.context.kg.privacyMax || (thread && thread.privacyMax) || "private";
    const recentTurns = thread && Array.isArray(thread.turns)
      ? thread.turns
          .slice(-4)
          .map((t) => ({ role: t.role || "user", text: String(t.text || t.content || "").slice(0, 320) }))
          .filter((t) => t.text)
      : [];
    try {
      const res = await doFetch(`http://127.0.0.1:${port}/knowledge-graph/api/query`, {
        method: "POST",
        headers: makeLocalHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          mode: "semantic",
          useEmbeddings: true,
          surface: (envelope.source && envelope.source.surface) || "context-router",
          query: queryText,
          recentTurns,
          tokenBudget: envelope.context.kg.tokenBudget,
          privacyMax,
        }),
        signal: AbortSignal.timeout(1200),
      });
      if (!res || !res.ok) return { kgContext: "", kgOverview: "" };
      const data = await res.json().catch(() => ({}));
      let kgContext = String(data.contextText || data.markdown || data.summary || "").trim();
      if (!kgContext && Array.isArray(data.nodes) && data.nodes.length) {
        kgContext = data.nodes
          .slice(0, 10)
          .map((n) => `- [${n.type}] ${n.label}${n.summary ? `: ${String(n.summary).slice(0, 100)}` : ""}`)
          .join("\n");
      }
      return {
        kgContext,
        kgOverview: String(data.overviewText || "").trim(),
      };
    } catch {
      return { kgContext: "", kgOverview: "" };
    }
  }

  async function fanOutReplySinks({ envelope, thread, replyText, title = "Polly · Pocket Cloud" }) {
    const sinks = envelope && envelope.outputContract && Array.isArray(envelope.outputContract.replySinks)
      ? envelope.outputContract.replySinks
      : [];
    const cleanText = String(replyText || "").trim();
    if (!sinks.length || !cleanText) return;

    for (const sink of sinks) {
      if (!sink || !sink.type || sink.type === "sse_stream") continue;
      if (sink.type === "mqtt_reply" && bus && typeof bus.publish === "function") {
        const dev = sink.deviceId || (envelope.source && envelope.source.deviceId) || "default";
        const formatted = formatOutputForSurface(cleanText, sink.format || envelope.outputContract.format, {
          maxChars: sink.maxChars || 420,
        });
        try {
          bus.publish(
            AI_MQTT_TOPICS.reply(dev),
            {
              v: 1,
              threadId: thread ? thread.threadId : null,
              deviceId: dev,
              title,
              text: formatted,
              ts: new Date().toISOString(),
            },
            { retain: false, qos: 0 }
          );
        } catch {}
      } else if (sink.type === "paper_caster") {
        const formatted = formatOutputForSurface(cleanText, "epaper_card", { maxChars: 420 });
        if (bus && typeof bus.publish === "function") {
          try {
            bus.publish(
              AI_MQTT_TOPICS.reply("epaper"),
              {
                v: 1,
                threadId: thread ? thread.threadId : null,
                title,
                text: formatted,
                ts: new Date().toISOString(),
              },
              { retain: false, qos: 0 }
            );
          } catch {}
        }
        if (typeof doFetch === "function" && paperCasterUrl) {
          doFetch(`${paperCasterUrl.replace(/\/+$/, "")}/api/ai/card`, {
            method: "POST",
            headers: makeLocalHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({
              threadId: thread ? thread.threadId : null,
              title,
              body: formatted,
            }),
            signal: AbortSignal.timeout(3000),
          }).catch(() => {});
        }
      } else if (sink.type === "even_hud" && typeof doFetch === "function" && evenCasterUrl) {
        const formatted = formatOutputForSurface(cleanText, "glasses_hud", { maxChars: 240 });
        doFetch(`${evenCasterUrl.replace(/\/+$/, "")}/api/hud/toast`, {
          method: "POST",
          headers: makeLocalHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            title,
            body: formatted,
            threadId: thread ? thread.threadId : null,
          }),
          signal: AbortSignal.timeout(2500),
        }).catch(() => {});
      } else if (sink.type === "sound_caster" && typeof doFetch === "function" && soundCasterUrl) {
        const formatted = formatOutputForSurface(cleanText, "spoken_tts", { maxSentences: 2, maxChars: 280 });
        doFetch(`${soundCasterUrl.replace(/\/+$/, "")}/api/announce`, {
          method: "POST",
          headers: makeLocalHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            text: formatted,
            targetId: sink.targetId || sink.roomId || undefined,
            chime: sink.chime !== false,
          }),
          signal: AbortSignal.timeout(4000),
        }).catch(() => {});
      }
    }
  }

  function resolveThreadForEnvelope(envelope) {
    const policy = envelope.routing.sessionPolicy;
    const { surface, deviceId, roomId, surfaceSessionId } = envelope.source;
    const requestedThreadId = envelope.routing.threadId;

    if (policy === "ephemeral") {
      return { thread: null, isNewThread: true, isSurfaceSwitch: false, targetSessionId: null, useDefaultSession: false };
    }

    let thread = null;
    if (requestedThreadId) {
      thread = contextStore.getThread(requestedThreadId);
    }

    if (!thread && policy === "thread_bound" && surfaceSessionId) {
      thread = contextStore.findBySurfaceBinding(surface, surfaceSessionId);
    }

    if (!thread && (policy === "follow_active" || policy === "pinned")) {
      thread = contextStore.getActiveThread();
      if (!thread && agyCore && typeof agyCore.getDefaultSessionId === "function") {
        const defId = agyCore.getDefaultSessionId();
        if (defId) {
          thread = contextStore.findBySessionId(defId);
          if (!thread) {
            thread = contextStore.syncFromAgyDefaultSession(defId)?.thread || null;
          }
        }
      }
    }

    if (!thread && policy === "agy_default" && agyCore && typeof agyCore.getDefaultSessionId === "function") {
      const defId = agyCore.getDefaultSessionId();
      if (defId) {
        thread = contextStore.findBySessionId(defId);
        if (!thread) {
          thread = contextStore.syncFromAgyDefaultSession(defId)?.thread || null;
        }
      }
    }

    if (!thread && envelope.routing.targetAgySessionId) {
      thread = contextStore.findBySessionId(envelope.routing.targetAgySessionId);
    }

    let isNewThread = false;
    let isSurfaceSwitch = false;
    if (!thread || policy === "new") {
      const titleSeed =
        (envelope.context.brief && envelope.context.brief.title) ||
        String(envelope.input.text || "").split(/\r?\n/)[0].slice(0, 72) ||
        `${surface} Conversation`;
      thread = contextStore.createThread({
        title: titleSeed,
        workspace: envelope.routing.workspace,
        surface,
        deviceId,
        roomId,
        surfaceSessionId,
        brief: envelope.context.brief,
        privacyMax: envelope.context.kg.privacyMax,
        primaryAgySessionId: envelope.routing.targetAgySessionId || null,
        setActive: policy === "follow_active" || policy === "agy_default" || !contextStore.getActiveThreadId(),
      });
      isNewThread = true;
    } else {
      const prevSurf = thread.activeSurface && thread.activeSurface.surface;
      isSurfaceSwitch = Boolean(prevSurf && prevSurf !== surface);
      thread = contextStore.bindSurface(thread.threadId, surface, surfaceSessionId, { deviceId, roomId });
      if (envelope.context.brief && Object.keys(envelope.context.brief).length) {
        thread = contextStore.patchThread(thread.threadId, { brief: envelope.context.brief });
      }
    }

    if (policy === "follow_active" || policy === "agy_default") {
      contextStore.setActiveThread(thread.threadId, { syncAgyDefault: policy === "agy_default" });
    }

    const targetSessionId =
      envelope.routing.targetAgySessionId ||
      (policy === "fork_with_capsule" ? null : thread.primaryAgySessionId) ||
      null;

    return {
      thread,
      isNewThread,
      isSurfaceSwitch,
      targetSessionId,
      useDefaultSession: policy === "agy_default" && !targetSessionId,
    };
  }

  function recordUserTurnIfApplicable(thread, envelope) {
    if (!thread || !envelope.input.text) return thread;
    if (envelope.source.actor === "worker") return thread;
    return contextStore.appendTurn(thread.threadId, {
      role: "user",
      text: envelope.input.text,
      surface: envelope.source.surface,
      deviceId: envelope.source.deviceId,
      agySessionId: thread.primaryAgySessionId || null,
    });
  }

  function ensureWorkloadOnThread(thread, { runId, sessionId, envelope, status = "running", resultSummary = "" }) {
    if (!thread || !runId) return;
    contextStore.upsertWorkload(thread.threadId, {
      id: (envelope.context && envelope.context.surfaceState && envelope.context.surfaceState.workloadId) || runId,
      title:
        (envelope.context && envelope.context.brief && envelope.context.brief.title) ||
        String(envelope.input.text || "").split(/\r?\n/)[0].slice(0, 80) ||
        "Background Task",
      kind: (envelope.context && envelope.context.surfaceState && envelope.context.surfaceState.kind) || envelope.routing.mode || "implement",
      status,
      agySessionId: sessionId || null,
      agyRunId: runId,
      resultSummary,
    });
  }

  // Subscribe to cold agyCore run events to keep thread turns, linkedWorkloads, MQTT, and reply sinks synced
  if (agyCore && typeof agyCore.onRunEvent === "function") {
    agyCore.onRunEvent((run, ev) => {
      const meta = agyRunMeta.get(run.runId);
      const threadId = (meta && meta.threadId) || run.threadId || null;
      if (!threadId) return;
      const thread = contextStore.getThread(threadId);
      if (!thread) return;

      if (ev.type === "init" && ev.conversationId && !meta?.isFork) {
        contextStore.patchThread(threadId, {
          primaryAgySessionId: run.sessionId,
          agyConversationId: ev.conversationId,
        });
      } else if (ev.type === "tool" && ev.tool) {
        publishMqttThreadEvent(threadId, "tool", { runId: run.runId, tool: ev.tool });
      } else if (ev.type === "progress") {
        publishMqttThreadEvent(threadId, "progress", {
          runId: run.runId,
          completedSteps: ev.completedSteps || 0,
          totalSteps: ev.totalSteps || 0,
          currentStep: ev.currentStep || "",
          steps: Array.isArray(ev.steps) ? ev.steps : [],
        });
      } else if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") {
        agyRunMeta.delete(run.runId);
        const replyText = String((ev.message && ev.message.text) || "").trim();
        const isFork = Boolean(meta && meta.isFork);

        if (isFork) {
          ensureWorkloadOnThread(thread, {
            runId: run.runId,
            sessionId: run.sessionId,
            envelope: meta.envelope,
            status: ev.type === "done" ? "completed" : ev.type === "cancelled" ? "cancelled" : "failed",
            resultSummary: replyText || ev.error || "",
          });
          publishMqttThreadEvent(threadId, "workload_updated", {
            runId: run.runId,
            sessionId: run.sessionId,
            status: ev.type,
            resultSummary: replyText.slice(0, 400),
          });
        } else {
          if (ev.conversationId || run.sessionId) {
            contextStore.patchThread(threadId, {
              ...(run.sessionId ? { primaryAgySessionId: run.sessionId } : {}),
              ...(ev.conversationId ? { agyConversationId: ev.conversationId } : {}),
            });
          }
          if (replyText) {
            contextStore.appendTurn(threadId, {
              role: "assistant",
              text: replyText,
              surface: meta && meta.envelope ? meta.envelope.source.surface : "web-agy",
              deviceId: meta && meta.envelope ? meta.envelope.source.deviceId : "default",
              model: (ev.message && ev.message.model) || "",
              agySessionId: run.sessionId,
            });
          }
          publishMqttThreadEvent(threadId, "turn_completed", {
            runId: run.runId,
            sessionId: run.sessionId,
            status: ev.type,
            surface: meta && meta.envelope ? meta.envelope.source.surface : "web-agy",
            replyPreview: replyText.slice(0, 280),
          });
          if (meta && meta.envelope && replyText) {
            fanOutReplySinks({
              envelope: meta.envelope,
              thread: contextStore.getThread(threadId),
              replyText,
              title: thread.title,
            }).catch(() => {});
          }
        }
      }
    });
  }

  async function runOllamaStream(run, { compiledPrompt, model, envelope, thread }) {
    if (typeof doFetch !== "function") {
      throw new Error("fetch unavailable for Ollama");
    }
    const targetModel = model && model !== "auto" ? model : process.env.OLLAMA_MODEL || "qwen2.5:3b";
    const ac = new AbortController();
    run.abortController = ac;
    const res = await doFetch(`${ollamaUrl.replace(/\/+$/, "")}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: targetModel,
        stream: true,
        messages: [{ role: "user", content: compiledPrompt }],
      }),
      signal: ac.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Ollama HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let full = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        const piece = parsed && parsed.message && typeof parsed.message.content === "string" ? parsed.message.content : "";
        if (piece) {
          full += piece;
          emitRouterRunEvent(run, { type: "delta", text: piece });
        }
      }
    }
    const cleanReply = full.trim();
    run.status = "done";
    run.finishedAt = new Date().toISOString();
    if (thread && cleanReply) {
      contextStore.appendTurn(thread.threadId, {
        role: "assistant",
        text: cleanReply,
        surface: envelope.source.surface,
        deviceId: envelope.source.deviceId,
        model: targetModel,
      });
      publishMqttThreadEvent(thread.threadId, "turn_completed", {
        runId: run.runId,
        status: "done",
        surface: envelope.source.surface,
        replyPreview: cleanReply.slice(0, 280),
      });
      await fanOutReplySinks({ envelope, thread, replyText: cleanReply, title: thread.title });
    }
    emitRouterRunEvent(run, {
      type: "done",
      runId: run.runId,
      threadId: thread ? thread.threadId : null,
      reply: cleanReply,
      message: { role: "assistant", text: cleanReply, model: targetModel },
    });
    closeRouterRunListeners(run);
  }

  async function route(rawEnvelope = {}) {
    const envelope = normalizeEnvelope(rawEnvelope);
    const { thread: resolvedThread, isNewThread, isSurfaceSwitch, targetSessionId, useDefaultSession } =
      resolveThreadForEnvelope(envelope);

    let thread = resolvedThread;
    const text = String(envelope.input.text || "").trim();

    if (envelope.routing.allowFastPath && text && (commandRouter || voiceLights)) {
      let execRes = null;
      if (commandRouter && typeof commandRouter.resolve === "function" && typeof commandRouter.dispatch === "function") {
        const resolved = commandRouter.resolve({
          intent: text,
          source: {
            surface: envelope.source.surface,
            actor: envelope.source.actor || "user",
            roomId: envelope.source.roomId || null,
            sessionId: thread ? thread.primaryAgySessionId : null,
          },
        });
        if (resolved && resolved.matched && resolved.policy && resolved.policy.allowed) {
          const disp = await commandRouter.dispatch({
            actionId: resolved.actionDef.id,
            params: resolved.envelope.params,
            source: resolved.envelope.source,
            options: resolved.envelope.options,
          });
          if (disp && disp.reply && disp.reply.ok) {
            const inner = disp.reply.result && typeof disp.reply.result === "object" ? disp.reply.result : {};
            execRes = {
              ok: true,
              durationMs: disp.reply.latencyMs || 0,
              intent: inner.intent || { actionId: resolved.actionDef.id, params: resolved.envelope.params },
              summary: disp.reply.summary,
              spokenSummary: inner.spokenSummary || disp.reply.summary,
              results: inner.results || [disp.reply.result],
            };
          }
        }
      } else if (voiceLights) {
        const fastCmd = voiceLights.parseVoiceLightCommand(text);
        if (fastCmd) {
          const out = await voiceLights.executeVoiceLightCommand(fastCmd, {
            baseUrl: `http://127.0.0.1:${port}/home-hub`,
            token: clusterToken,
          });
          if (out && out.ok) execRes = out;
        }
      }
      if (execRes && execRes.ok) {
        const spoken = execRes.spokenSummary || execRes.summary;
        if (thread) {
          thread = recordUserTurnIfApplicable(thread, envelope);
          thread = contextStore.appendTurn(thread.threadId, {
            role: "assistant",
            text: spoken,
            surface: envelope.source.surface,
            deviceId: envelope.source.deviceId,
            model: "voice-fast-path",
          });
          publishMqttThreadEvent(thread.threadId, "turn_completed", {
            fastPath: true,
            surface: envelope.source.surface,
            replyPreview: spoken,
          });
        }
        await fanOutReplySinks({
          envelope,
          thread,
          replyText: spoken,
          title: (thread && thread.title) || "Smart Home",
        });
        return {
          statusCode: 200,
          ok: true,
          fastPath: true,
          hostNodeId: nodeId,
          requestId: envelope.requestId,
          threadId: thread ? thread.threadId : null,
          sessionId: thread ? thread.primaryAgySessionId : null,
          conversationId: thread ? thread.agyConversationId : null,
          tier: "fast_path",
          transcript: text,
          fastPathMs: execRes.durationMs || 0,
          intent: execRes.intent,
          summary: execRes.summary,
          spokenSummary: spoken,
          reply: spoken,
          results: execRes.results,
        };
      }
    }

    if (!text && (!envelope.input.images || !envelope.input.images.length)) {
      const err = new Error("Missing prompt text or audio input");
      err.statusCode = 400;
      throw err;
    }

    const kgPromise = fetchKgContext(envelope, thread);
    const { kgContext, kgOverview } = await kgPromise;

    const existingSession =
      targetSessionId && agyCore && typeof agyCore.getSession === "function"
        ? agyCore.getSession(targetSessionId)
        : null;

    const hasExistingConversation = Boolean(existingSession || (thread && thread.agyConversationId));
    const includeContinuity = Boolean(
      envelope.routing.sessionPolicy === "fork_with_capsule" ||
        envelope.routing.tier === "local_ollama" ||
        (thread && (isSurfaceSwitch || !hasExistingConversation) && Array.isArray(thread.recentTurns) && thread.recentTurns.length > 0)
    );

    const clusterContext = typeof getClusterContext === "function" ? getClusterContext() : "";
    const compiled = compileRoutedPrompt({
      envelope,
      thread,
      session: existingSession,
      kgContext,
      kgOverview,
      clusterContext,
      includeContinuity,
      metaInstructions:
        envelope.outputContract.allowMetaBlock && envelope.context.surfaceState && envelope.context.surfaceState.metaInstructions
          ? envelope.context.surfaceState.metaInstructions
          : "",
    });

    if (thread) {
      thread = contextStore.updateWatermarks(thread.threadId, compiled.watermarkPatch);
      thread = recordUserTurnIfApplicable(thread, envelope);
      publishActiveThreadState(contextStore.getActiveThread());
    }

    const requestedTier = envelope.routing.tier;
    const warmCanRun = Boolean(
      requestedTier === "warm_fast" &&
        warmPool &&
        typeof warmPool.isAvailable === "function" &&
        warmPool.isAvailable() &&
        (!envelope.input.images || envelope.input.images.length === 0)
    );

    if (warmCanRun) {
      const runId = makeId("wrun");
      const warmKey = (thread && thread.threadId) || envelope.source.surfaceSessionId || envelope.requestId;
      const ac = new AbortController();
      const run = {
        runId,
        threadId: thread ? thread.threadId : null,
        sessionId: targetSessionId || (thread && thread.primaryAgySessionId) || null,
        warmKey,
        status: "running",
        cancelled: false,
        events: [],
        listeners: new Set(),
        abortController: ac,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      };
      pruneRouterRuns();
      routerRuns.set(runId, run);
      emitRouterRunEvent(run, {
        type: "route_resolved",
        runId,
        threadId: run.threadId,
        sessionId: run.sessionId,
        conversationId: thread ? thread.agyConversationId : null,
        tier: "warm_fast",
      });
      if (thread) {
        publishMqttThreadEvent(thread.threadId, "turn_started", {
          runId,
          surface: envelope.source.surface,
          tier: "warm_fast",
        });
      }

      const requestedWarmModel =
        envelope.routing.model && envelope.routing.model !== "auto"
          ? envelope.routing.model
          : resolveModelTier("fast");
      const quotaWarm =
        agyCore && typeof agyCore.resolveModelForQuota === "function"
          ? agyCore.resolveModelForQuota({
              requestedModel: requestedWarmModel,
              taskTier: "fast",
              forceModel: Boolean(envelope.routing && envelope.routing.forceModel),
            })
          : null;
      const modelId = quotaWarm ? quotaWarm.model : requestedWarmModel;

      let warmWorkspace = envelope.routing.workspace || (thread && thread.workspace) || null;
      if (agyCore && typeof agyCore.resolveWorkspace === "function") {
        try {
          warmWorkspace = agyCore.resolveWorkspace(warmWorkspace);
        } catch {
          try {
            const wsList = agyCore.listWorkspaces ? agyCore.listWorkspaces() : [];
            warmWorkspace = (wsList[0] && wsList[0].path) || warmWorkspace;
          } catch {}
        }
      }

      warmPool
        .runTurn({
          key: warmKey,
          model: modelId,
          conversationId: (thread && thread.agyConversationId) || "",
          workspace: warmWorkspace,
          prompt: compiled.prompt,
          collisionPolicy: envelope.routing.collisionPolicy,
          signal: ac.signal,
          onDelta: (deltaText) => {
            emitRouterRunEvent(run, { type: "delta", text: deltaText });
          },
        })
        .then(async (res) => {
          if (run.cancelled) return;
          run.status = "done";
          run.finishedAt = new Date().toISOString();
          const cleanReply = String(res.text || "").trim();
          if (thread) {
            if (res.conversationId) {
              const latestThread = contextStore.getThread(thread.threadId) || thread;
              const existingPolicyMap = (latestThread.contextWatermarks && latestThread.contextWatermarks.surfacePolicyBySession) || {};
              const existingMetaMap = (latestThread.contextWatermarks && latestThread.contextWatermarks.metaSentBySession) || {};
              const threadPolicyKey = existingPolicyMap[`thread:${thread.threadId}`] || `${envelope.source.surface}:${envelope.outputContract.format}`;
              contextStore.patchThread(thread.threadId, {
                agyConversationId: res.conversationId,
                contextWatermarks: {
                  surfacePolicyBySession: {
                    ...existingPolicyMap,
                    [res.conversationId]: threadPolicyKey,
                  },
                  metaSentBySession: {
                    ...existingMetaMap,
                    [res.conversationId]: true,
                  },
                },
              });
            }
            if (cleanReply) {
              contextStore.appendTurn(thread.threadId, {
                role: "assistant",
                text: cleanReply,
                surface: envelope.source.surface,
                deviceId: envelope.source.deviceId,
                model: res.model || modelId,
                agySessionId: run.sessionId,
              });
            }
            publishMqttThreadEvent(thread.threadId, "turn_completed", {
              runId,
              status: "done",
              surface: envelope.source.surface,
              conversationId: res.conversationId || null,
              replyPreview: cleanReply.slice(0, 280),
            });
            await fanOutReplySinks({
              envelope,
              thread: contextStore.getThread(thread.threadId),
              replyText: cleanReply,
              title: thread.title,
            });
          }
          emitRouterRunEvent(run, {
            type: "done",
            runId,
            threadId: run.threadId,
            sessionId: run.sessionId,
            conversationId: res.conversationId || null,
            warmHit: Boolean(res.warmHit),
            workerSpawnMs: res.workerSpawnMs || 0,
            reply: cleanReply,
            message: { role: "assistant", text: cleanReply, model: res.model || modelId },
          });
          closeRouterRunListeners(run);
        })
        .catch((err) => {
          if (run.cancelled) return;
          run.status = "error";
          run.finishedAt = new Date().toISOString();
          const msg = err && err.message ? err.message : String(err);
          emitRouterRunEvent(run, { type: "error", runId, threadId: run.threadId, error: msg });
          closeRouterRunListeners(run);
        });

      return {
        statusCode: 202,
        ok: true,
        hostNodeId: nodeId,
        requestId: envelope.requestId,
        threadId: thread ? thread.threadId : null,
        sessionId: run.sessionId,
        conversationId: thread ? thread.agyConversationId : null,
        runId,
        tier: "warm_fast",
        streamUrl: `/api/ai/stream/${encodeURIComponent(runId)}`,
      };
    }

    if (requestedTier === "local_ollama" || !agyCore || !agyCore.isAvailable()) {
      const runId = makeId("orun");
      const run = {
        runId,
        threadId: thread ? thread.threadId : null,
        sessionId: null,
        status: "running",
        cancelled: false,
        events: [],
        listeners: new Set(),
        abortController: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
      };
      pruneRouterRuns();
      routerRuns.set(runId, run);
      emitRouterRunEvent(run, {
        type: "route_resolved",
        runId,
        threadId: run.threadId,
        tier: "local_ollama",
      });

      runOllamaStream(run, {
        compiledPrompt: compiled.prompt,
        model: envelope.routing.model,
        envelope,
        thread,
      }).catch((err) => {
        if (run.cancelled) return;
        run.status = "error";
        run.finishedAt = new Date().toISOString();
        emitRouterRunEvent(run, {
          type: "error",
          runId,
          threadId: run.threadId,
          error: err && err.message ? err.message : String(err),
        });
        closeRouterRunListeners(run);
      });

      return {
        statusCode: 202,
        ok: true,
        hostNodeId: nodeId,
        requestId: envelope.requestId,
        threadId: thread ? thread.threadId : null,
        sessionId: null,
        conversationId: null,
        runId,
        tier: "local_ollama",
        streamUrl: `/api/ai/stream/${encodeURIComponent(runId)}`,
      };
    }

    if (requestedTier === "queue") {
      const job = agyCore.enqueueJob({
        title: (envelope.context.brief && envelope.context.brief.title) || text.slice(0, 72),
        prompt: compiled.prompt,
        workspace: envelope.routing.workspace || (thread && thread.workspace) || null,
        model: envelope.routing.model !== "auto" ? envelope.routing.model : null,
        forceModel: Boolean(envelope.routing.forceModel),
        mode: envelope.routing.mode || "plan",
        source: envelope.source.surface,
      });
      if (thread && job) {
        contextStore.upsertWorkload(thread.threadId, {
          id: job.id,
          title: job.title,
          kind: envelope.routing.mode || "plan",
          status: job.status || "queued",
        });
        publishMqttThreadEvent(thread.threadId, "workload_updated", { jobId: job.id, status: job.status });
      }
      return {
        statusCode: 202,
        ok: true,
        hostNodeId: nodeId,
        requestId: envelope.requestId,
        threadId: thread ? thread.threadId : null,
        tier: "queue",
        job,
      };
    }

    // Default: full_agy via agyCore.startChatTurn
    const isFork = envelope.routing.sessionPolicy === "fork_with_capsule";
    const started = agyCore.startChatTurn({
      sessionId: isFork ? null : targetSessionId,
      useDefaultSession: !isFork && useDefaultSession,
      prompt: compiled.prompt,
      compiledPrompt: true,
      images: envelope.input.images && envelope.input.images.length ? envelope.input.images : null,
      workspace: envelope.routing.workspace || (thread && thread.workspace) || null,
      model: envelope.routing.model && envelope.routing.model !== "auto" ? envelope.routing.model : null,
      forceModel: Boolean(envelope.routing.forceModel),
      mode: envelope.routing.mode || "auto",
      source: envelope.source.surface,
      via: envelope.source.surface,
      threadId: thread ? thread.threadId : null,
      ephemeral: envelope.routing.sessionPolicy === "ephemeral",
      suppressPush:
        envelope.source.actor === "worker" ||
        !["pocket-cloud", "pocket-cloud-ui", "cli"].includes(envelope.source.surface),
    });

    if (thread) {
      agyRunMeta.set(started.runId, {
        threadId: thread.threadId,
        isFork,
        envelope,
      });
      if (isFork) {
        ensureWorkloadOnThread(thread, {
          runId: started.runId,
          sessionId: started.sessionId,
          envelope,
          status: "running",
        });
        publishMqttThreadEvent(thread.threadId, "workload_updated", {
          runId: started.runId,
          sessionId: started.sessionId,
          status: "running",
        });
      } else {
        if (!thread.primaryAgySessionId && started.sessionId) {
          contextStore.patchThread(thread.threadId, { primaryAgySessionId: started.sessionId });
        }
        publishMqttThreadEvent(thread.threadId, "turn_started", {
          runId: started.runId,
          sessionId: started.sessionId,
          surface: envelope.source.surface,
          tier: "full_agy",
        });
      }
    }

    return {
      statusCode: 202,
      ok: true,
      hostNodeId: nodeId,
      requestId: envelope.requestId,
      threadId: thread ? thread.threadId : null,
      sessionId: started.sessionId,
      conversationId: thread ? thread.agyConversationId : null,
      runId: started.runId,
      tier: "full_agy",
      streamUrl: `/api/ai/stream/${encodeURIComponent(started.runId)}`,
    };
  }

  async function routeAudio(audioBuf, opts = {}) {
    if (!audioBuf || !audioBuf.length) {
      const err = new Error("Empty audio payload");
      err.statusCode = 400;
      throw err;
    }
    if (typeof pcm16ToWavBuffer !== "function" || typeof computePcm16Stats !== "function" || typeof transcribeWithWhisper !== "function") {
      const err = new Error("Whisper audio pipeline unavailable");
      err.statusCode = 503;
      throw err;
    }

    const sampleRate = parseInt(opts.sampleRate || 16000, 10) || 16000;
    const wavBuf = pcm16ToWavBuffer(audioBuf, sampleRate, 1, 16);
    const audioStats = computePcm16Stats(wavBuf);

    if (typeof opts.onWavDebug === "function") {
      try { opts.onWavDebug(wavBuf, audioStats); } catch {}
    }

    if (audioStats.samples < 3200 || audioStats.rms < 80 || audioStats.peak < 300) {
      return {
        statusCode: 422,
        ok: false,
        error: "Audio too quiet / silence",
        audioStats,
      };
    }

    let transcription;
    try {
      transcription = await transcribeWithWhisper(wavBuf, { rms: audioStats.rms });
    } catch (err) {
      return {
        statusCode: 502,
        ok: false,
        error: err && err.message ? err.message : String(err),
      };
    }

    if (!transcription || !transcription.text) {
      return {
        statusCode: 422,
        ok: false,
        error: "No speech detected in audio",
        whisperMs: transcription ? transcription.durationMs : 0,
        audioStats,
      };
    }

    const replySinks = [];
    const sinkSpec = String(opts.replySink || "").trim().toLowerCase();
    if (sinkSpec === "sound-caster" || sinkSpec === "sound_caster") {
      replySinks.push({ type: "sound_caster", roomId: opts.roomId || null });
    } else if (sinkSpec === "even-hud" || sinkSpec === "even_hud") {
      replySinks.push({ type: "even_hud" });
    } else if (sinkSpec === "epaper" || sinkSpec === "paper-caster" || sinkSpec === "paper_caster") {
      replySinks.push({ type: "paper_caster" });
    } else if (sinkSpec === "mqtt" || sinkSpec === "mqtt_reply") {
      replySinks.push({ type: "mqtt_reply", deviceId: opts.deviceId || "default" });
    }

    const surface = String(opts.surface || "esp-voice").trim().toLowerCase() || "esp-voice";
    const routed = await route({
      source: {
        surface,
        app: opts.app || surface,
        deviceId: opts.deviceId || "esp-echo-whisper",
        roomId: opts.roomId || null,
        surfaceSessionId: opts.surfaceSessionId || null,
      },
      routing: {
        threadId: opts.threadId || null,
        sessionPolicy: opts.sessionPolicy || (opts.sessionId ? "pinned" : opts.useDefaultSession === false ? "new" : "follow_active"),
        targetAgySessionId: opts.sessionId || null,
        workspace: opts.workspace || null,
        model: opts.model || "auto",
        mode: opts.mode || "auto",
        allowFastPath: opts.fastPath !== false,
        tier: opts.tier || "full_agy",
      },
      input: {
        modality: "text",
        text: transcription.text,
        rawTranscript: transcription.text,
        audio: { sampleRate },
      },
      outputContract: {
        ...(replySinks.length ? { replySinks } : {}),
      },
    });

    return {
      ...routed,
      transcript: transcription.text,
      whisperMs: transcription.durationMs,
      audioStats,
      defaultSessionId: agyCore && typeof agyCore.getDefaultSessionId === "function" ? agyCore.getDefaultSessionId() : null,
    };
  }

  async function handoffThread(threadId, rawReq = {}) {
    const existing = contextStore.getThread(threadId);
    if (!existing) {
      return { ok: false, notFound: true, statusCode: 404, error: "Thread not found" };
    }
    const req = normalizeHandoffRequest(rawReq);
    const capsule = buildHandoffCapsule(existing);

    if (req.mode === "attach") {
      const updated = contextStore.bindSurface(existing.threadId, req.targetSurface, req.surfaceSessionId, {
        deviceId: req.deviceId,
        roomId: req.roomId,
      });
      contextStore.setActiveThread(existing.threadId, { syncAgyDefault: true });
      publishActiveThreadState(updated);
      publishMqttThreadEvent(existing.threadId, "handoff", {
        mode: "attach",
        fromSurface: existing.activeSurface ? existing.activeSurface.surface : null,
        targetSurface: req.targetSurface,
        format: req.format,
        title: updated.title,
        capsulePreview: capsule.slice(0, 360),
      });

      if (req.replySinks.length) {
        const fakeEnv = normalizeEnvelope({
          source: { surface: req.targetSurface, deviceId: req.deviceId, roomId: req.roomId },
          outputContract: { format: req.format, replySinks: req.replySinks },
        });
        await fanOutReplySinks({
          envelope: fakeEnv,
          thread: updated,
          replyText: capsule || updated.title,
          title: `Handoff: ${updated.title}`,
        });
      }

      return {
        ok: true,
        statusCode: 200,
        mode: "attach",
        thread: updated,
        capsule,
      };
    }

    // fork_with_capsule
    if (!req.prompt) {
      return {
        ok: true,
        statusCode: 200,
        mode: "fork_with_capsule",
        thread: existing,
        capsule,
      };
    }

    const routed = await route({
      source: {
        surface: req.targetSurface,
        deviceId: req.deviceId,
        roomId: req.roomId,
        surfaceSessionId: req.surfaceSessionId,
        actor: "worker",
      },
      routing: {
        threadId: existing.threadId,
        sessionPolicy: "fork_with_capsule",
        tier: "full_agy",
        workspace: req.workspace || existing.workspace || null,
        model: req.model || "auto",
        mode: req.workerMode || "auto",
        allowFastPath: false,
      },
      input: {
        modality: "text",
        text: req.prompt,
      },
      context: {
        brief: req.title ? { ...existing.brief, title: req.title } : existing.brief,
        surfaceState: { kind: req.kind || "implement" },
      },
      outputContract: {
        format: req.format,
        replySinks: req.replySinks,
      },
    });

    return {
      ok: true,
      statusCode: routed.statusCode || 202,
      mode: "fork_with_capsule",
      thread: contextStore.getThread(existing.threadId),
      capsule,
      runId: routed.runId || null,
      sessionId: routed.sessionId || null,
      streamUrl: routed.streamUrl || null,
    };
  }

  async function handleMqttIngress(topic, payload) {
    const parts = String(topic || "").split("/");
    const surface = parts[3] || "esp-voice";
    const deviceId = parts[4] || "default";
    const body = payload && typeof payload === "object" ? { ...payload } : {};
    body.source = {
      surface,
      deviceId,
      ...(body.source && typeof body.source === "object" ? body.source : {}),
    };
    if (!body.source.surface) body.source.surface = surface;
    if (!body.source.deviceId) body.source.deviceId = deviceId;
    try {
      return await route(body);
    } catch (err) {
      log(`[context-router] MQTT ingress error on ${topic}: ${err && err.message ? err.message : String(err)}`);
      return null;
    }
  }

  return {
    route,
    routeAudio,
    handoffThread,
    attachSseStream,
    cancelRun,
    handleMqttIngress,
    publishActiveThreadState,
    publishMqttThreadEvent,
    fetchKgContext,
  };
}

module.exports = {
  createContextRouter,
};
