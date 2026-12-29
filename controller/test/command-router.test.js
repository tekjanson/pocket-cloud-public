"use strict";

const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const eventBus = require("../../shared/event-bus");
const { createCommandProvider } = require("../../shared/command-bus");
const { createCommandRouter } = require("../../agent/command-router");
const { createContextStore } = require("../../agent/context-store");
const { createContextRouter } = require("../../agent/context-router");

function createMockBus(clientId = "router") {
  const subs = [];
  const emitter = new EventEmitter();
  let connected = true;
  return {
    TOPIC_ROOT: eventBus.TOPIC_ROOT,
    on: (ev, fn) => emitter.on(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
    setConnected: (val) => {
      connected = Boolean(val);
    },
    getSnapshot: () => ({ connected, clientId }),
    subscribe: (filter, handler) => {
      const entry = { filter, handler };
      subs.push(entry);
      return () => {
        const i = subs.indexOf(entry);
        if (i >= 0) subs.splice(i, 1);
      };
    },
    publish: (topic, payload, opts = {}) => {
      const msg = {
        topic,
        payload: typeof payload === "string" ? payload : JSON.stringify(payload),
        json: payload && typeof payload === "object" ? payload : null,
        retain: Boolean(opts.retain),
      };
      for (const s of subs) {
        if (eventBus.mqttWire.matchTopic(s.filter, topic)) {
          setImmediate(() => s.handler(msg));
        }
      }
      return { ok: true, topic };
    },
    sendCommand: (domain, scope, action, params = {}, opts = {}) => {
      const topic = `${eventBus.TOPIC_ROOT}/cmd/${domain}/${scope}/${action}`;
      const corr = (opts.envelope && opts.envelope.correlationId) || `corr_${Date.now()}`;
      const replyTo = `${eventBus.TOPIC_ROOT}/reply/${clientId}/${corr}`;
      const env = {
        ...(opts.envelope || {}),
        correlationId: corr,
        action,
        params,
        replyTo,
      };
      if (!opts.waitForReply) {
        return { ok: true, topic };
      }
      return new Promise((resolve, reject) => {
        let done = false;
        const unsub = subs.push({
          filter: replyTo,
          handler: (msg) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(msg.json);
          },
        });
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          reject(new Error(`MQTT RPC timeout (${topic})`));
        }, opts.timeoutMs || 1500);
        for (const s of subs) {
          if (eventBus.mqttWire.matchTopic(s.filter, topic)) {
            setImmediate(() => s.handler({ topic, json: env }));
          }
        }
        void unsub;
      });
    },
    onCommand: (domain, scope, handler) => {
      const filter = `${eventBus.TOPIC_ROOT}/cmd/${domain}/${scope}/+`;
      const entry = {
        filter,
        handler: async (msg) => {
          const parts = msg.topic.split("/");
          const action = parts[parts.length - 1] || "";
          const payload = msg.json || {};
          const res = await handler(action, payload.params || payload, {
            domain,
            scope: parts.slice(4, -1).join("/"),
            envelope: payload,
            correlationId: payload.correlationId,
            replyTo: payload.replyTo,
          });
          if (payload.replyTo) {
            const out = { ...res };
            delete out.__commandReply;
            for (const s of subs) {
              if (eventBus.mqttWire.matchTopic(s.filter, payload.replyTo)) {
                setImmediate(() => s.handler({ topic: payload.replyTo, json: out }));
              }
            }
          }
        },
      };
      subs.push(entry);
      return () => {
        const i = subs.indexOf(entry);
        if (i >= 0) subs.splice(i, 1);
      };
    },
  };
}

test("commandRouter aggregates manifests and KG groups, enforces policy, deduplicates, and cascades MQTT -> HTTP", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmd-router-test-"));
  const kgPath = path.join(tmpDir, "kg.json");
  fs.writeFileSync(
    kgPath,
    JSON.stringify({
      nodes: {
        "device_group:sitting_room_holiday": {
          id: "device_group:sitting_room_holiday",
          type: "device_group",
          label: "Sitting Room Holiday Lights",
          aliases: ["christmas lights", "holiday lights"],
          summary: "Tree plug + Christmas Star + Govee strip",
          attrs: {
            roomId: "sitting_room",
            z2mTargets: ["Christmas Tree Plug"],
            haEntities: ["light.govee_strip"],
            bleTargets: ["christmas-star"],
          },
        },
      },
      edges: [],
    })
  );

  const bus = createMockBus("agent-1");
  let remoteExecCount = 0;

  // Spin up an HTTP fallback server for provider
  let httpExecCount = 0;
  let provider = null;
  const httpSrv = http.createServer((req, res) => {
    if (req.url === "/api/cmd/execute" && req.method === "POST") {
      httpExecCount += 1;
      return provider.handleHttpExecute(req, res);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => httpSrv.listen(0, "127.0.0.1", r));
  const httpPort = httpSrv.address().port;

  try {
    provider = createCommandProvider({
      bus,
      app: "home-hub",
      instanceId: "host-1",
      version: "1.3.34",
      httpBaseUrl: `http://127.0.0.1:${httpPort}`,
      actions: [
        {
          id: "home.group.control",
          domain: "home",
          scope: "group",
          action: "control",
          title: "Control device group",
          privacyMin: "household",
          safetyLevel: "safe",
          paramsSchema: {
            type: "object",
            required: ["group"],
            properties: {
              group: { type: "string" },
              state: { type: "string", default: "ON" },
            },
          },
          handler: async (params) => {
            remoteExecCount += 1;
            return { ok: true, summary: `Toggled group ${params.group} -> ${params.state}`, params };
          },
        },
        {
          id: "home.device.control",
          domain: "home",
          scope: "device",
          action: "control",
          title: "Control single device",
          privacyMin: "household",
          safetyLevel: "safe",
          handler: async (params) => ({ ok: true, summary: `Controlled ${params.target}`, params }),
        },
      ],
    });

    const router = createCommandRouter({
      bus,
      nodeId: "workstation-1",
      kgPath,
      clusterToken: "tok",
    });

    provider.start();
    await new Promise((r) => setTimeout(r, 30));

    // Catalog includes provider actions + KG groups + local actions
    const cat = router.getCatalog({ domain: "home" });
    assert.ok(cat.actions.some((a) => a.id === "home.group.control"));
    assert.ok(cat.groups.some((g) => g.id === "device_group:sitting_room_holiday"));

    // Privacy check: esp-voice cannot invoke private cluster.overview.get
    const denied = await router.dispatch({
      actionId: "cluster.overview.get",
      source: { surface: "esp-voice" },
    });
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.reply.policyDenied, true);

    // Critical device 409 check
    const crit = await router.dispatch({
      actionId: "home.device.control",
      params: { target: "Garage Freezer", state: "OFF" },
      source: { surface: "pocket-call" },
    });
    assert.equal(crit.statusCode, 409);
    assert.equal(crit.reply.requiresConfirmation, true);

    // Intent resolution + MQTT RPC + idempotency deduplication
    const first = await router.dispatch({
      intent: "turn on sitting room holiday lights",
      source: { surface: "pocket-call" },
      options: { idempotencyKey: "idem-holiday-1" },
    });
    assert.equal(first.statusCode, 200);
    assert.equal(first.reply.ok, true);
    assert.equal(remoteExecCount, 1);

    const dup = await router.dispatch({
      intent: "turn on sitting room holiday lights",
      source: { surface: "pocket-call" },
      options: { idempotencyKey: "idem-holiday-1" },
    });
    assert.equal(dup.statusCode, 200);
    assert.equal(dup.reply.deduplicated, true);
    assert.equal(remoteExecCount, 1);

    // HTTP fallback when MQTT is disconnected
    bus.setConnected(false);
    const viaHttp = await router.dispatch({
      actionId: "home.group.control",
      params: { group: "sitting_room_holiday", state: "OFF" },
      source: { surface: "home-hub" },
    });
    assert.equal(viaHttp.statusCode, 200);
    assert.equal(viaHttp.reply.ok, true);
    assert.equal(httpExecCount, 1);
    assert.equal(remoteExecCount, 2);

    // Batch execution
    const batchRes = await router.dispatch({
      batch: [
        { actionId: "home.group.control", params: { group: "sitting_room_holiday", state: "ON" } },
        { actionId: "home.device.control", params: { target: "Sitting Room Lamp", state: "ON" } },
      ],
      sequential: true,
      source: { surface: "home-hub" },
    });
    assert.equal(batchRes.statusCode, 200);
    assert.equal(batchRes.reply.batch, true);
    assert.equal(batchRes.reply.succeeded, 2);

    // History buffer populated
    const hist = router.getHistory({ limit: 10 });
    assert.ok(hist.length >= 4);
  } finally {
    if (provider) provider.stop();
    httpSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("context-router routes fast_path through commandRouter", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-cmd-test-"));
  try {
    const contextStore = createContextStore({ clusterDir: tmpDir });
    const bus = createMockBus("ctx-1");
    const commandRouter = createCommandRouter({ bus, nodeId: "ws-1" });
    commandRouter.registerLocalAction({
      id: "sound.announce",
      domain: "sound",
      scope: "speakers",
      action: "announce",
      title: "Announce on speakers",
      privacyMin: "household",
      aliases: ["announce dinner is ready"],
      handler: async () => ({ ok: true, summary: "Announced on house speakers.", spokenSummary: "I announced that on the house speakers." }),
    });

    const ctxRouter = createContextRouter({
      nodeId: "ws-1",
      contextStore,
      commandRouter,
    });

    const res = await ctxRouter.route({
      surface: "pocket-call",
      input: { text: "announce dinner is ready" },
      routing: { allowFastPath: true },
    });
    assert.equal(res.ok, true);
    assert.equal(res.fastPath, true);
    assert.equal(res.tier, "fast_path");
    assert.equal(res.spokenSummary, "I announced that on the house speakers.");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Knowledge Graph home.control_group resolves and executes bus_cmd via executeCachedAction", async () => {
  const { executeCachedAction, getGraphStore } = require("../lib/graph");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-bus-cmd-"));
  const prevEnv = process.env.POCKET_CLOUD_GRAPH_PATH;
  process.env.POCKET_CLOUD_GRAPH_PATH = path.join(tmpDir, "kg.json");
  try {
    const store = getGraphStore({ autoSyncIfEmpty: false });
    store.upsertNode({
      id: "device_group:sitting_room_holiday",
      type: "device_group",
      label: "Sitting Room Holiday",
      attrs: { roomId: "sitting_room" },
    });
    store.save();

    const dispatched = [];
    const out = await executeCachedAction({
      actionId: "home.control_group",
      params: { target: "sitting_room_holiday", state: "ON" },
      commandDispatcher: async (actionId, params, opts) => {
        dispatched.push({ actionId, params, opts });
        return { ok: true, summary: `Controlled ${params.group}` };
      },
    });
    assert.equal(out.ok, true);
    assert.equal(out.executed, true);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].actionId, "home.group.control");
    assert.equal(dispatched[0].params.group, "sitting_room_holiday");
  } finally {
    if (prevEnv === undefined) delete process.env.POCKET_CLOUD_GRAPH_PATH;
    else process.env.POCKET_CLOUD_GRAPH_PATH = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("commandRouter resolves longest alias and extracts trailing query parameter for waymark.blog.read", () => {
  const bus = createMockBus("wm-query");
  const router = createCommandRouter({ bus, nodeId: "ws-1" });
  router.registerLocalAction({
    id: "waymark.blog.read",
    domain: "waymark",
    scope: "blog",
    action: "read",
    title: "Read Waymark blog post or draft",
    privacyMin: "private",
    safetyLevel: "safe",
    aliases: ["read blog", "read blog draft", "read blog post"],
    paramsSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
      },
    },
    handler: async (params) => ({ ok: true, summary: `Read ${params.query}` }),
  });

  const resolved = router.resolve({
    intent: "read blog draft Small Hands Big Magic",
    source: { surface: "pocket-call" },
  });
  assert.equal(resolved.matched, true);
  assert.equal(resolved.actionDef.id, "waymark.blog.read");
  assert.equal(resolved.envelope.params.query, "Small Hands Big Magic");
});
