"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const { defaultRegistry } = require("./registry");
const { resolveModelTier } = require("./model-tiers");

function createHarnessWarmPool({
  harness = null,
  getDriver = null,
  registry = defaultRegistry,
  homeDir = os.homedir(),
  resolveBinary = null,
  buildChildEnv = null,
  resolveWorkspace = null,
  cwd = process.cwd(),
  addDirs = [],
  idleTtlMs = 15 * 60 * 1000,
  enabled = true,
  spawnFn = null,
  logger = null,
} = {}) {
  const workers = new Map();
  const keyChains = new Map();
  const lastConversationByKey = new Map();
  let currentHarnessId = harness;
  let closed = false;

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const [key, w] of workers.entries()) {
      if (!w.busy && now - w.lastUsedAt > idleTtlMs) {
        killWorker(key);
      }
    }
  }, 60000);
  if (typeof reaper.unref === "function") reaper.unref();

  function activeDriver() {
    if (typeof getDriver === "function") {
      try {
        const d = getDriver();
        if (d) return d;
      } catch {}
    }
    return registry.resolveDriver(currentHarnessId, { homeDir });
  }

  function resolveEffectiveCwd(workspace = null) {
    let resolvedWs = workspace;
    if (resolvedWs && typeof resolveWorkspace === "function") {
      try {
        resolvedWs = resolveWorkspace(resolvedWs);
      } catch {}
    }
    if (resolvedWs && fs.existsSync(resolvedWs)) return resolvedWs;
    if (cwd && fs.existsSync(cwd)) return cwd;
    return homeDir || os.homedir();
  }

  function getBinaryForDriver(driver) {
    if (closed || !enabled) return null;
    if (spawnFn) return { bin: `mock-${driver.id}`, useShell: false };
    if (typeof resolveBinary === "function") {
      const res = resolveBinary(driver);
      if (!res) return null;
      return typeof res === "string" ? { bin: res, useShell: false } : res;
    }
    return driver.resolveBinary({ homeDir });
  }

  function getChildEnvForDriver(driver) {
    if (typeof buildChildEnv === "function") {
      return buildChildEnv(driver);
    }
    if (typeof driver.buildChildEnv === "function") {
      return driver.buildChildEnv({ homeDir });
    }
    return { ...process.env, POCKET_CLOUD_AGY: "1", POCKET_CLOUD_HARNESS: driver.id };
  }

  function isAvailable() {
    if (closed || !enabled) return false;
    return Boolean(getBinaryForDriver(activeDriver()));
  }

  function killWorker(key) {
    const w = workers.get(key);
    if (!w) return;
    if (w.conversationId) lastConversationByKey.set(`${w.harnessId}::${key}`, w.conversationId);
    workers.delete(key);
    w.dead = true;
    if (w.activeTurn) {
      w.activeTurn.reject(Object.assign(new Error("Worker cancelled"), { name: "AbortError" }));
      w.activeTurn = null;
    }
    if (w.initReject) {
      w.initReject(new Error("Worker terminated"));
      w.initReject = null;
    }
    try {
      w.child.kill("SIGKILL");
    } catch {}
  }

  function setHarness(nextHarnessId) {
    currentHarnessId = nextHarnessId || null;
    const nextDriver = activeDriver();
    for (const [key, w] of Array.from(workers.entries())) {
      if (!w.busy && w.harnessId !== nextDriver.id) {
        killWorker(key);
      }
    }
    return nextDriver.id;
  }

  function resolveEffectiveModel(driver, model) {
    if (model && String(model).trim()) return String(model).trim();
    return driver.defaultModel || resolveModelTier("fast");
  }

  function spawnWorker({ key, driver, model, conversationId = "", workspace = null }) {
    const resolved = getBinaryForDriver(driver);
    if (!resolved) {
      throw new Error(`Harness '${driver.id}' binary unavailable`);
    }
    const effectiveModel = resolveEffectiveModel(driver, model);
    const args = typeof driver.buildWarmWorkerArgs === "function"
      ? driver.buildWarmWorkerArgs({
          model: effectiveModel,
          conversationId,
          addDirs,
          effort: "low",
          disableSlashCommands: true,
        })
      : driver.buildChatArgs({
          prompt: "",
          model: effectiveModel,
          mode: "auto",
          conversationId,
          addDirs,
        });

    const effectiveCwd = resolveEffectiveCwd(workspace);
    const doSpawn = spawnFn || spawn;
    const child = doSpawn(resolved.bin, args, {
      cwd: effectiveCwd,
      env: getChildEnvForDriver(driver),
      shell: Boolean(resolved.useShell),
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (logger) {
      logger.info("warm_worker_spawn", { key, harness: driver.id, model: effectiveModel, resumed: Boolean(conversationId) });
    }

    const parser = driver.createStreamParser();
    const waitsForInit = !(driver.capabilities && driver.capabilities.warmWorkerWaitsForInit === false);
    const worker = {
      key,
      harnessId: driver.id,
      driver,
      model: effectiveModel,
      workspace: effectiveCwd,
      conversationId: conversationId || "",
      child,
      ready: !waitsForInit,
      busy: false,
      dead: false,
      buf: "",
      stderr: "",
      lastUsedAt: Date.now(),
      initResolve: null,
      initReject: null,
      activeTurn: null,
      isFreshSpawn: true,
      lastContextId: "",
    };

    if (waitsForInit) {
      worker.readyPromise = new Promise((resolve, reject) => {
        worker.initResolve = resolve;
        worker.initReject = reject;
        const t = setTimeout(() => {
          if (!worker.ready && !worker.dead) {
            if (logger) logger.warn("warm_worker_init_timeout", { key, harness: driver.id, model: effectiveModel });
            killWorker(key);
            reject(new Error(`Warm ${driver.id} worker init timeout`));
          }
        }, 10000);
        if (typeof t.unref === "function") t.unref();
        worker._initTimer = t;
      });
    } else {
      worker.readyPromise = Promise.resolve(worker);
    }

    function handleLine(rawLine) {
      const events = parser.parseLine(rawLine);
      for (const ev of events) {
        if (ev.type === "init") {
          if (ev.conversationId) {
            worker.conversationId = String(ev.conversationId);
            lastConversationByKey.set(`${driver.id}::${key}`, worker.conversationId);
            if (worker.activeTurn && typeof worker.activeTurn.onConversationId === "function") {
              try { worker.activeTurn.onConversationId(worker.conversationId); } catch {}
            }
          }
          worker.ready = true;
          if (worker._initTimer) {
            clearTimeout(worker._initTimer);
            worker._initTimer = null;
          }
          if (worker.initResolve) {
            const r = worker.initResolve;
            worker.initResolve = null;
            worker.initReject = null;
            r(worker);
          }
          continue;
        }

        const turn = worker.activeTurn;
        if (!turn) continue;

        if (ev.type === "meta") {
          if (ev.conversationId) {
            worker.conversationId = String(ev.conversationId);
            lastConversationByKey.set(`${driver.id}::${key}`, worker.conversationId);
            if (typeof turn.onConversationId === "function") {
              try { turn.onConversationId(worker.conversationId); } catch {}
            }
          }
          continue;
        }

        if (ev.type === "tool") {
          if (typeof turn.onTool === "function") {
            try { turn.onTool({ name: ev.name, state: ev.state || "ACTIVE" }); } catch {}
          }
          continue;
        }

        if (ev.type === "delta" && typeof ev.text === "string" && ev.text.length > 0) {
          turn.text += ev.text;
          if (typeof turn.onDelta === "function") {
            try { turn.onDelta(ev.text); } catch {}
          }
          continue;
        }

        if (ev.type === "result") {
          if (ev.conversationId) {
            worker.conversationId = String(ev.conversationId);
            lastConversationByKey.set(`${driver.id}::${key}`, worker.conversationId);
          }
          let finalText = turn.text;
          if (typeof ev.response === "string" && ev.response.length > turn.text.length) {
            const remainder = ev.response.startsWith(turn.text)
              ? ev.response.slice(turn.text.length)
              : !turn.text
                ? ev.response
                : "";
            if (remainder && typeof turn.onDelta === "function") {
              try { turn.onDelta(remainder); } catch {}
            }
            turn.text = ev.response;
            finalText = ev.response;
          }
          worker.activeTurn = null;
          worker.busy = false;
          worker.lastUsedAt = Date.now();
          worker.isFreshSpawn = false;
          if (ev.isError || ev.error) {
            turn.reject(new Error(ev.error || `Warm ${driver.id} worker error`));
          } else {
            turn.resolve({
              text: String(finalText || "").trim(),
              conversationId: worker.conversationId,
              durationSec: ev.durationSec ?? null,
              model: worker.model,
              harnessId: driver.id,
            });
          }
        }
      }
    }

    child.stdout.on("data", (chunk) => {
      worker.buf += chunk.toString("utf8");
      let nl;
      while ((nl = worker.buf.indexOf("\n")) !== -1) {
        const line = worker.buf.slice(0, nl);
        worker.buf = worker.buf.slice(nl + 1);
        handleLine(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      worker.stderr = (worker.stderr + chunk.toString("utf8")).slice(-1200);
    });

    child.on("close", (code) => {
      worker.dead = true;
      if (workers.get(key) === worker) workers.delete(key);
      if (logger && code !== 0 && code !== null) {
        logger.warn("warm_worker_closed", { key, harness: driver.id, code, stderr: worker.stderr.trim().slice(-160) });
      }
      if (worker._initTimer) {
        clearTimeout(worker._initTimer);
        worker._initTimer = null;
      }
      if (worker.initReject) {
        const rej = worker.initReject;
        worker.initReject = null;
        worker.initResolve = null;
        rej(new Error(`Warm worker exited (${code}): ${worker.stderr.trim() || "closed"}`));
      }
      if (worker.activeTurn) {
        const turn = worker.activeTurn;
        worker.activeTurn = null;
        worker.busy = false;
        turn.reject(new Error(`Warm worker closed (${code}): ${worker.stderr || "no stderr"}`));
      }
    });

    child.on("error", (err) => {
      worker.dead = true;
      if (workers.get(key) === worker) workers.delete(key);
      if (worker.initReject) {
        const rej = worker.initReject;
        worker.initReject = null;
        worker.initResolve = null;
        rej(err);
      }
      if (worker.activeTurn) {
        const turn = worker.activeTurn;
        worker.activeTurn = null;
        worker.busy = false;
        turn.reject(err);
      }
    });

    workers.set(key, worker);
    return worker;
  }

  async function ensureWorker({ key, model, conversationId = "", workspace = null, driver = null }) {
    const targetDriver = driver || activeDriver();
    if (!getBinaryForDriver(targetDriver)) {
      throw new Error(`Warm ${targetDriver.id} worker unavailable`);
    }
    const effectiveModel = resolveEffectiveModel(targetDriver, model);
    const existing = workers.get(key);
    if (
      existing &&
      !existing.dead &&
      existing.model === effectiveModel &&
      existing.harnessId === targetDriver.id
    ) {
      await existing.readyPromise;
      return { worker: existing, warmHit: true };
    }
    const convToUse = conversationId || (existing && existing.harnessId === targetDriver.id ? existing.conversationId : "") || lastConversationByKey.get(`${targetDriver.id}::${key}`) || "";
    if (existing) {
      killWorker(key);
    }
    const created = spawnWorker({
      key,
      driver: targetDriver,
      model: effectiveModel,
      conversationId: convToUse,
      workspace,
    });
    await created.readyPromise;
    return { worker: created, warmHit: false };
  }

  async function prewarm({ key = "default", model = null, conversationId = "", workspace = null } = {}) {
    const driver = activeDriver();
    if (closed || !enabled || !getBinaryForDriver(driver)) {
      return { ok: false, warm: false, harnessId: driver.id };
    }
    if (driver.capabilities && driver.capabilities.warmPool === false) {
      return { ok: true, warm: false, supported: false, harnessId: driver.id, conversationId: "" };
    }
    try {
      const effectiveConv = conversationId || lastConversationByKey.get(`${driver.id}::${key}`) || "";
      const { worker, warmHit } = await ensureWorker({
        key,
        model: resolveEffectiveModel(driver, model),
        conversationId: effectiveConv,
        workspace,
        driver,
      });
      return {
        ok: true,
        warm: true,
        warmHit,
        alreadyWarm: warmHit,
        harnessId: driver.id,
        conversationId: worker.conversationId || "",
      };
    } catch (err) {
      return {
        ok: false,
        warm: false,
        harnessId: driver.id,
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  function cancelTurn(key) {
    const w = workers.get(key);
    if (!w) return { ok: false, notFound: true };
    killWorker(key);
    return { ok: true, key, cancelled: true };
  }

  async function executePerTurnFallback({
    key,
    driver,
    model,
    conversationId = "",
    workspace = null,
    prompt,
    rebuiltContextId = "",
    signal = null,
    onDelta = null,
    onTool = null,
    onConversationId = null,
    timeoutMs = 45000,
  }) {
    const resolved = getBinaryForDriver(driver);
    if (!resolved) {
      throw new Error(`Harness '${driver.id}' binary unavailable`);
    }
    if (signal && signal.aborted) {
      throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    }
    const convKey = `${driver.id}::${key}`;
    const effectiveConv = conversationId || lastConversationByKey.get(convKey) || "";
    const isFresh = !effectiveConv;
    const includeRebuiltContext = Boolean(rebuiltContextId);
    const promptText = typeof prompt === "function" ? prompt(isFresh, includeRebuiltContext) : String(prompt || "");
    const effectiveModel = resolveEffectiveModel(driver, model);
    const args = driver.buildChatArgs({
      prompt: promptText,
      model: effectiveModel,
      mode: "auto",
      conversationId: effectiveConv || null,
      addDirs,
    });
    const doSpawn = spawnFn || spawn;
    const child = doSpawn(resolved.bin, args, {
      cwd: resolveEffectiveCwd(workspace),
      env: getChildEnvForDriver(driver),
      shell: Boolean(resolved.useShell),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parser = driver.createStreamParser();

    return await new Promise((resolve, reject) => {
      let settled = false;
      let buf = "";
      let stderr = "";
      let text = "";
      let activeConv = effectiveConv;
      let resultReceived = false;
      let durationSec = null;

      const finish = (err, res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal && onAbort) {
          try { signal.removeEventListener("abort", onAbort); } catch {}
        }
        if (err) reject(err);
        else resolve(res);
      };

      const onAbort = () => {
        try { child.kill("SIGKILL"); } catch {}
        finish(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      };
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        finish(new Error(`${driver.id} turn timeout`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      const processLine = (rawLine) => {
        const events = parser.parseLine(rawLine);
        for (const ev of events) {
          if ((ev.type === "init" || ev.type === "meta") && ev.conversationId) {
            activeConv = String(ev.conversationId);
            lastConversationByKey.set(convKey, activeConv);
            if (typeof onConversationId === "function") {
              try { onConversationId(activeConv); } catch {}
            }
          } else if (ev.type === "tool" && typeof onTool === "function") {
            try { onTool({ name: ev.name, state: ev.state || "ACTIVE" }); } catch {}
          } else if (ev.type === "delta" && typeof ev.text === "string" && ev.text) {
            text += ev.text;
            if (typeof onDelta === "function") {
              try { onDelta(ev.text); } catch {}
            }
          } else if (ev.type === "result") {
            resultReceived = true;
            if (ev.conversationId) {
              activeConv = String(ev.conversationId);
              lastConversationByKey.set(convKey, activeConv);
            }
            if (typeof ev.response === "string" && ev.response.length > text.length) {
              const remainder = ev.response.startsWith(text)
                ? ev.response.slice(text.length)
                : !text
                  ? ev.response
                  : "";
              if (remainder && typeof onDelta === "function") {
                try { onDelta(remainder); } catch {}
              }
              text = ev.response;
            }
            durationSec = ev.durationSec ?? null;
            if (ev.isError || ev.error) {
              finish(new Error(ev.error || `${driver.id} worker error`));
              return;
            }
          }
        }
      };

      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          processLine(line);
        }
      });
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-1200);
      });
      child.on("error", (err) => finish(err));
      child.on("close", (code) => {
        if (buf.trim()) processLine(buf);
        if (settled) return;
        if (code !== 0 && !resultReceived) {
          finish(new Error(`${driver.id} worker exited (${code}): ${stderr.trim() || "closed"}`));
          return;
        }
        finish(null, {
          text: String(text || "").trim(),
          conversationId: activeConv,
          durationSec,
          model: effectiveModel,
          isFreshSession: isFresh,
          wasFresh: isFresh,
          warmHit: false,
          workerSpawnMs: 0,
          harnessId: driver.id,
        });
      });
    });
  }

  async function executeOnWorker({
    key,
    driver,
    model,
    conversationId = "",
    workspace = null,
    prompt,
    rebuiltContextId = "",
    signal = null,
    onDelta = null,
    onTool = null,
    onConversationId = null,
    timeoutMs = 45000,
  }) {
    if (driver.capabilities && driver.capabilities.warmPool === false) {
      return await executePerTurnFallback({
        key,
        driver,
        model,
        conversationId,
        workspace,
        prompt,
        rebuiltContextId,
        signal,
        onDelta,
        onTool,
        onConversationId,
        timeoutMs,
      });
    }

    const t0 = Date.now();
    const { worker, warmHit } = await ensureWorker({ key, model, conversationId, workspace, driver });
    const spawnMs = warmHit ? 0 : Date.now() - t0;

    if (signal && signal.aborted) {
      throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    }

    const wasFresh = worker.isFreshSpawn;
    const includeRebuiltContext = Boolean(rebuiltContextId && worker.lastContextId !== rebuiltContextId);
    const promptText = typeof prompt === "function" ? prompt(wasFresh, includeRebuiltContext) : String(prompt || "");
    if (rebuiltContextId) {
      worker.lastContextId = rebuiltContextId;
    }
    if (worker.conversationId) {
      lastConversationByKey.set(`${driver.id}::${key}`, worker.conversationId);
      if (typeof onConversationId === "function") {
        try { onConversationId(worker.conversationId); } catch {}
      }
    }

    return await new Promise((resolve, reject) => {
      let settled = false;
      let timeout = null;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        killWorker(key);
        reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      };

      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (signal) {
          try { signal.removeEventListener("abort", onAbort); } catch {}
        }
        killWorker(key);
        reject(new Error(`Warm ${driver.id} turn timeout`));
      }, timeoutMs);
      if (typeof timeout.unref === "function") timeout.unref();

      worker.busy = true;
      worker.lastUsedAt = Date.now();
      worker.activeTurn = {
        text: "",
        onDelta,
        onTool,
        onConversationId,
        resolve: (res) => {
          if (settled) return;
          settled = true;
          if (timeout) clearTimeout(timeout);
          if (signal) {
            try { signal.removeEventListener("abort", onAbort); } catch {}
          }
          if (res.conversationId) {
            lastConversationByKey.set(`${driver.id}::${key}`, res.conversationId);
            if (typeof onConversationId === "function") {
              try { onConversationId(res.conversationId); } catch {}
            }
          }
          resolve({
            ...res,
            isFreshSession: wasFresh,
            wasFresh,
            warmHit,
            workerSpawnMs: spawnMs,
          });
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          if (timeout) clearTimeout(timeout);
          if (signal) {
            try { signal.removeEventListener("abort", onAbort); } catch {}
          }
          reject(err);
        },
      };

      const formatted = typeof driver.formatWarmUserMessage === "function"
        ? driver.formatWarmUserMessage(promptText)
        : JSON.stringify({ event: "user", message: { role: "user", content: promptText } });
      try {
        worker.child.stdin.write(formatted + "\n");
      } catch (err) {
        worker.activeTurn = null;
        worker.busy = false;
        killWorker(key);
        reject(err);
      }
    });
  }

  async function runTurn({
    key = "default",
    model = null,
    conversationId = "",
    workspace = null,
    prompt,
    collisionPolicy = "queue",
    rebuiltContextId = "",
    signal = null,
    onDelta = null,
    onTool = null,
    onConversationId = null,
    timeoutMs = 45000,
  } = {}) {
    const driver = activeDriver();

    if (collisionPolicy === "fork") {
      const forkKey = `${key}:fork:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`;
      try {
        return await executeOnWorker({
          key: forkKey,
          driver,
          model,
          conversationId,
          workspace,
          prompt,
          rebuiltContextId,
          signal,
          onDelta,
          onTool,
          onConversationId,
          timeoutMs,
        });
      } finally {
        killWorker(forkKey);
      }
    }

    if (collisionPolicy === "barge_in") {
      const existing = workers.get(key);
      if (existing && (existing.busy || existing.harnessId !== driver.id)) {
        killWorker(key);
      }
      return await executeOnWorker({
        key,
        driver,
        model,
        conversationId,
        workspace,
        prompt,
        rebuiltContextId,
        signal,
        onDelta,
        onTool,
        onConversationId,
        timeoutMs,
      });
    }

    // Default: "queue" — serialize turns per key
    const prev = keyChains.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() =>
      executeOnWorker({
        key,
        driver: activeDriver(),
        model,
        conversationId,
        workspace,
        prompt,
        rebuiltContextId,
        signal,
        onDelta,
        onTool,
        onConversationId,
        timeoutMs,
      })
    );
    keyChains.set(key, next);
    try {
      return await next;
    } finally {
      if (keyChains.get(key) === next) {
        keyChains.delete(key);
      }
    }
  }

  function getStats() {
    const driver = activeDriver();
    return {
      harness: driver.id,
      available: isAvailable(),
      activeWorkers: workers.size,
      busyWorkers: Array.from(workers.values()).filter((w) => w.busy).length,
    };
  }

  function status() {
    const out = [];
    for (const w of workers.values()) {
      out.push({
        key: w.key,
        harnessId: w.harnessId,
        model: w.model,
        ready: w.ready,
        busy: w.busy,
        conversationId: w.conversationId || "",
      });
    }
    return out;
  }

  function close() {
    closed = true;
    clearInterval(reaper);
    for (const key of Array.from(workers.keys())) {
      killWorker(key);
    }
  }

  return {
    isAvailable,
    setHarness,
    getHarnessId: () => activeDriver().id,
    prewarm,
    runTurn,
    cancelTurn,
    getStats,
    status,
    close,
  };
}

module.exports = {
  createHarnessWarmPool,
};
