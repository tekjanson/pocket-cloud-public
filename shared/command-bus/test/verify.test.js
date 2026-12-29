"use strict";

const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const http = require("node:http");
const test = require("node:test");

const eventBus = require("../../event-bus");
const {
  COMMAND_VERSION,
  TOPIC_ROOT,
  capabilityTopic,
  commandTopic,
  auditEventTopic,
  validateManifest,
  normalizeCommandEnvelope,
  validateParams,
  formatCommandReply,
  evaluateCommandPolicy,
  isCriticalTarget,
  createCommandProvider,
  createCommandClient,
} = require("../index");

function createLoopbackBusPair() {
  const subs = [];
  const retained = new Map();
  const published = [];

  function makeBus(clientId) {
    const emitter = new EventEmitter();
    return {
      TOPIC_ROOT,
      clientId,
      on: (ev, fn) => emitter.on(ev, fn),
      off: (ev, fn) => emitter.off(ev, fn),
      emitStatus: (connected) => emitter.emit("status", { connected }),
      subscribe: (filter, handler) => {
        const entry = { filter, handler };
        subs.push(entry);
        return () => {
          const idx = subs.indexOf(entry);
          if (idx >= 0) subs.splice(idx, 1);
        };
      },
      publish: (topic, payload, opts = {}) => {
        const msg = {
          topic,
          payload: typeof payload === "string" ? payload : JSON.stringify(payload),
          json: payload && typeof payload === "object" ? payload : null,
          retain: Boolean(opts.retain),
          qos: opts.qos || 0,
        };
        published.push(msg);
        if (opts.retain) retained.set(topic, msg);
        for (const s of subs) {
          if (eventBus.mqttWire.matchTopic(s.filter, topic)) {
            setImmediate(() => s.handler(msg));
          }
        }
        return { ok: true, topic };
      },
      onCommand: (domain, scope, handler) => {
        const filter = `${TOPIC_ROOT}/cmd/${domain}/${scope}/+`;
        const entry = {
          filter,
          handler: async (msg) => {
            const parts = msg.topic.split("/");
            const action = parts[parts.length - 1] || "";
            const scopeVal = parts.slice(4, -1).join("/");
            const payload = msg.json && typeof msg.json === "object" ? msg.json : {};
            const params = payload.params && typeof payload.params === "object" ? payload.params : payload;
            const res = await handler(action, params, {
              domain,
              scope: scopeVal,
              topic: msg.topic,
              payload,
              envelope: payload,
              cmdId: payload.cmdId || null,
              actionId: payload.actionId || null,
              source: payload.source || null,
              options: payload.options || null,
              replyTo: payload.replyTo || null,
              correlationId: payload.correlationId || null,
            });
            if (payload.replyTo) {
              const out = { ...res };
              delete out.__commandReply;
              makeBus(clientId).publish(payload.replyTo, out, { retain: false });
            }
          },
        };
        subs.push(entry);
        return () => {
          const idx = subs.indexOf(entry);
          if (idx >= 0) subs.splice(idx, 1);
        };
      },
    };
  }

  return {
    providerBus: makeBus("provider-1"),
    callerBus: makeBus("caller-1"),
    retained,
    published,
  };
}

test("schema validation, envelope normalization, and param checks", () => {
  const m = validateManifest({
    app: "home-hub",
    instanceId: "pi-1",
    version: "1.3.34",
    httpBaseUrl: "http://127.0.0.1:3100/home-hub/",
    actions: [
      {
        id: "home.room.lights",
        title: "Control room lights",
        safetyLevel: "safe",
        privacyMin: "household",
        paramsSchema: {
          type: "object",
          required: ["room"],
          properties: {
            room: { type: "string", minLength: 1 },
            brightness: { type: "integer", minimum: 0, maximum: 254, default: 128 },
          },
        },
      },
    ],
  });
  assert.equal(m.valid, true);
  assert.equal(m.manifest.httpBaseUrl, "http://127.0.0.1:3100/home-hub");
  assert.deepEqual(m.manifest.domains, ["home"]);
  assert.equal(m.manifest.actions[0].scope, "room");
  assert.equal(m.manifest.actions[0].action, "lights");

  const env = normalizeCommandEnvelope({ actionId: "home.room.lights", params: { room: "sitting_room" }, surface: "pocket-call" });
  assert.equal(env.v, COMMAND_VERSION);
  assert.equal(env.domain, "home");
  assert.equal(env.scope, "room");
  assert.equal(env.action, "lights");
  assert.equal(env.source.surface, "pocket-call");

  const pOk = validateParams(env.params, m.manifest.actions[0].paramsSchema);
  assert.equal(pOk.valid, true);
  assert.equal(pOk.params.brightness, 128);

  const pBad = validateParams({ room: "office", brightness: 999 }, m.manifest.actions[0].paramsSchema);
  assert.equal(pBad.valid, false);
  assert.match(pBad.errors[0], /<= 254/);

  const reply = formatCommandReply({ ok: true, cmdId: env.cmdId, actionId: env.actionId, summary: "Lights on" });
  assert.equal(reply.v, 1);
  assert.equal(reply.status, "ok");

  assert.equal(capabilityTopic("home-hub", "n1"), "pocketcloud/v1/capabilities/home-hub/n1");
  assert.equal(commandTopic("home", "room", "lights"), "pocketcloud/v1/cmd/home/room/lights");
  assert.equal(auditEventTopic("pocket-call", "home"), "pocketcloud/v1/events/command/pocket-call/home");
});

test("policy enforces surface privacy ceiling and critical target confirmation", () => {
  const denied = evaluateCommandPolicy({
    envelope: normalizeCommandEnvelope({ actionId: "cluster.node.reboot", source: { surface: "esp-voice" } }),
    actionDef: { id: "cluster.node.reboot", privacyMin: "admin", safetyLevel: "safe" },
  });
  assert.equal(denied.allowed, false);
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.policyDenied, true);

  const allowedPrivate = evaluateCommandPolicy({
    envelope: normalizeCommandEnvelope({ actionId: "pocket-call.callback.trigger", source: { surface: "pocket-call" } }),
    actionDef: { id: "pocket-call.callback.trigger", privacyMin: "private", safetyLevel: "safe" },
  });
  assert.equal(allowedPrivate.allowed, true);

  assert.ok(isCriticalTarget({ target: "Garage Freezer" }));
  const confirmReq = evaluateCommandPolicy({
    envelope: normalizeCommandEnvelope({
      actionId: "home.device.control",
      params: { target: "Garage Freezer", state: "OFF" },
      source: { surface: "pocket-call" },
    }),
    actionDef: { id: "home.device.control", privacyMin: "household", safetyLevel: "safe" },
  });
  assert.equal(confirmReq.allowed, false);
  assert.equal(confirmReq.statusCode, 409);
  assert.equal(confirmReq.requiresConfirmation, true);

  const confirmed = evaluateCommandPolicy({
    envelope: normalizeCommandEnvelope({
      actionId: "home.device.control",
      params: { target: "Garage Freezer", state: "OFF" },
      source: { surface: "pocket-call" },
      options: { confirmCritical: true },
    }),
    actionDef: { id: "home.device.control", privacyMin: "household", safetyLevel: "safe" },
  });
  assert.equal(confirmed.allowed, true);
});

test("command provider handles MQTT RPC, audit events, dryRun, and HTTP execute fallback", async () => {
  const { providerBus, callerBus, retained, published } = createLoopbackBusPair();
  let sideEffectCount = 0;

  const provider = createCommandProvider({
    bus: providerBus,
    app: "test-lights",
    instanceId: "host-1",
    version: "1.0.0",
    httpBaseUrl: "http://127.0.0.1:4999",
    actions: [
      {
        id: "lights.ble.set",
        domain: "lights",
        scope: "ble",
        action: "set",
        title: "Set BLE light",
        privacyMin: "household",
        safetyLevel: "safe",
        paramsSchema: {
          type: "object",
          required: ["target"],
          properties: {
            target: { type: "string" },
            brightness: { type: "integer", minimum: 0, maximum: 100, default: 50 },
          },
        },
        handler: async (params) => {
          sideEffectCount += 1;
          return { ok: true, summary: `Set ${params.target} to ${params.brightness}%`, params };
        },
      },
    ],
  });

  provider.start();
  assert.ok(retained.has("pocketcloud/v1/capabilities/test-lights/host-1"));
  assert.equal(retained.get("pocketcloud/v1/capabilities/test-lights/host-1").json.actions[0].id, "lights.ble.set");

  // MQTT RPC roundtrip
  const rpcReply = await new Promise((resolve) => {
    const replyTopic = `${TOPIC_ROOT}/reply/caller-1/corr_123`;
    callerBus.subscribe(replyTopic, (msg) => resolve(msg.json));
    callerBus.publish(`${TOPIC_ROOT}/cmd/lights/ble/set`, {
      v: 1,
      cmdId: "cmd_123",
      correlationId: "corr_123",
      actionId: "lights.ble.set",
      params: { target: "christmas-star", brightness: 10 },
      source: { surface: "pocket-call", actor: "user" },
      replyTo: replyTopic,
    });
  });

  assert.equal(rpcReply.ok, true);
  assert.equal(rpcReply.status, "ok");
  assert.equal(rpcReply.summary, "Set christmas-star to 10%");
  assert.equal(sideEffectCount, 1);
  assert.ok(published.some((p) => p.topic === "pocketcloud/v1/events/command/pocket-call/lights"));

  // Dry run skips handler
  const dry = await provider.execute({
    actionId: "lights.ble.set",
    params: { target: "christmas-star" },
    options: { dryRun: true },
  });
  assert.equal(dry.statusCode, 200);
  assert.equal(dry.reply.status, "dry_run");
  assert.equal(sideEffectCount, 1);

  // HTTP execute endpoint
  const srv = http.createServer((req, res) => {
    if (req.url === "/api/cmd/execute" && req.method === "POST") {
      return provider.handleHttpExecute(req, res);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = srv.address().port;
    const httpRes = await fetch(`http://127.0.0.1:${port}/api/cmd/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        actionId: "lights.ble.set",
        params: { target: "christmas-star", brightness: 25 },
        source: { surface: "home-hub" },
      }),
    });
    assert.equal(httpRes.status, 200);
    const body = await httpRes.json();
    assert.equal(body.ok, true);
    assert.equal(sideEffectCount, 2);
  } finally {
    srv.close();
    provider.stop();
  }
});

test("command client sends surface metadata and token", async () => {
  const calls = [];
  const client = createCommandClient({
    clusterAgentUrl: "http://127.0.0.1:8080",
    clusterToken: "secret-tok",
    surface: "home-hub",
    actor: "ui",
    fetchFn: async (url, opts) => {
      calls.push({ url, opts });
      return {
        status: 200,
        json: async () => ({ ok: true, actions: [] }),
      };
    },
  });

  await client.getCatalog({ domain: "home", q: "lights" });
  await client.dispatch({ actionId: "home.room.lights", params: { room: "office", state: "ON" } });
  await client.getHistory({ limit: 10 });

  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /\/api\/cmd\/catalog\?domain=home&q=lights$/);
  assert.equal(calls[1].opts.headers["X-Cluster-Token"], "secret-tok");
  const dispatched = JSON.parse(calls[1].opts.body);
  assert.equal(dispatched.source.surface, "home-hub");
  assert.equal(dispatched.actionId, "home.room.lights");
});
