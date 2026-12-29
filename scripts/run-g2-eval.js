#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const { createPocketCallApp } = require("../apps/pocket-call/server");
const { createEvenCasterApp } = require("../apps/even-caster/server");
const { resolveClusterToken } = require("../shared/app-kit");
const { createJudge, saveRunArtifacts } = require("../shared/ai-eval");

const REPO_ROOT = path.resolve(__dirname, "..");
const SUITE_PATH = path.join(REPO_ROOT, "shared", "ai-eval", "suites", "even-g2-platform.json");

function parseArgs(argv) {
  const opts = {
    strict: argv.includes("--strict"),
    noJudge: argv.includes("--no-judge"),
    filter: "",
    clusterAgentUrl: process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  };
  const fIdx = argv.indexOf("--filter");
  if (fIdx !== -1 && argv[fIdx + 1]) {
    opts.filter = String(argv[fIdx + 1]).trim();
  }
  return opts;
}

function startSseMonitor(sseUrl) {
  const abort = new AbortController();
  const stateFrames = [];
  const customEvents = [];

  const loop = (async () => {
    const res = await fetch(sseUrl, { headers: { Accept: "text/event-stream" }, signal: abort.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let evName = "message";
          let dataStr = "";
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          try {
            const parsed = JSON.parse(dataStr);
            if (evName === "state" && parsed && parsed.state) {
              stateFrames.push({ ts: Date.now(), reason: parsed.reason, state: parsed.state });
            } else {
              customEvents.push({ ts: Date.now(), event: evName, data: parsed });
            }
          } catch {}
        }
      }
    } catch (err) {
      if (!err || err.name !== "AbortError") throw err;
    }
  })();

  return {
    stateFrames,
    customEvents,
    close: async () => {
      abort.abort();
      await loop.catch(() => {});
    },
  };
}

function evaluateDeterministicTurn(sc, turnSpec, turnOut, sseFramesSlice, customEventsSlice) {
  const checks = [];
  const violations = [];
  const fail = (code, msg) => violations.push({ code, message: msg, severity: "error" });
  const pass = (code, msg) => checks.push({ code, message: msg });

  // Universal zero-flash / zero-menu check across SSE frames during this turn
  for (const f of sseFramesSlice) {
    const scn = f.state && f.state.activeScene;
    const cmp = f.state && f.state.compiled;
    if (scn && scn.source === "channel:pocket-call") {
      fail("scene_flash", `Flashed legacy channel:pocket-call (${scn.title}) during turn`);
    }
    if (cmp && cmp.sdkContainer && cmp.sdkContainer.menuObject !== undefined) {
      fail("menu_object_present", "Compiled SDK container unexpectedly included menuObject");
    }
    if (cmp && cmp.footer && /(?:tap|swipe|double-tap)/i.test(cmp.footer)) {
      fail("touch_footer", `Found prohibited touch-hint footer: ${cmp.footer}`);
    }
    if (cmp && !cmp.isBlank && cmp.sdkContainer && cmp.sdkContainer.containerTotalNum !== 2) {
      fail("container_count_drift", `Expected 2 floating containers, got ${cmp.sdkContainer.containerTotalNum}`);
    }
  }
  if (!violations.some((v) => v.code === "scene_flash")) {
    pass("zero_flash", "No legacy Call HUD flashes");
  }

  const textOut = String(turnOut.tip || turnOut.reply || turnOut.text || turnOut.assistantText || "").trim();

  if (turnSpec.expectPause !== undefined) {
    const paused = Boolean(turnOut.listeningPaused);
    if (paused !== turnSpec.expectPause) {
      fail("pause_state", `Expected listeningPaused=${turnSpec.expectPause}, got ${paused}`);
    } else {
      pass("pause_state", `listeningPaused=${paused}`);
    }
  }

  if (turnSpec.expectCameraRequested) {
    const gotCam = customEventsSlice.some((e) => e.event === "camera_requested");
    if (!gotCam) {
      fail("camera_requested", "Expected camera_requested SSE event");
    } else {
      pass("camera_requested", "camera_requested SSE event emitted");
    }
  }

  if (sc.mode === "copilot") {
    const wasSilent = Boolean(turnOut.silent || turnOut.ignored);
    if (turnSpec.expectSilent) {
      if (!wasSilent) {
        fail("false_positive_popup", `Co-Pilot popped up on non-signal turn: "${textOut}"`);
      } else {
        pass("silence_precision", "Correctly stayed silent");
      }
    }
    if (turnSpec.expectPopup) {
      if (wasSilent || !textOut) {
        fail("missed_popup", "Co-Pilot stayed silent when KG pop-up was expected");
      } else {
        pass("kg_popup", `Pop-up (${turnOut.sourceTag || "KG"}): ${textOut}`);
      }
    }
    if (turnSpec.expectKgHits) {
      if ((turnOut.kgNodeCount || 0) < 1) {
        fail("kg_miss", "Expected at least 1 live Knowledge Graph hit");
      } else {
        pass("kg_hit", `Matched ${turnOut.kgNodeCount} KG node(s)`);
      }
    }
  } else if (!turnSpec.expectPause && !turnSpec.expectCameraRequested && turnSpec.expectPause !== false) {
    if (!textOut) {
      fail("empty_reply", "Expected non-empty Polly Call reply");
    } else {
      if (/^(?:got it|sure thing|certainly|absolutely|great question)\b/i.test(textOut)) {
        fail("chatbot_opener", `Prohibited filler opener in reply: ${textOut.slice(0, 40)}`);
      }
      if (/[*`#]/.test(textOut)) {
        fail("markdown_leak", "Found markdown formatting in G2 glasses reply");
      }
      if (textOut.length > 360) {
        fail("too_long", `G2 reply too long (${textOut.length} chars)`);
      }
      pass("call_reply_shape", `${textOut.length} chars, clean plain text`);
    }
  }

  if (turnSpec.mustMatchRegex && textOut) {
    const re = new RegExp(turnSpec.mustMatchRegex, "i");
    if (!re.test(textOut)) {
      fail("content_mismatch", `Reply "${textOut}" did not match /${turnSpec.mustMatchRegex}/i`);
    } else {
      pass("content_match", `Matched /${turnSpec.mustMatchRegex}/i`);
    }
  }

  return {
    passed: violations.length === 0,
    checks,
    violations,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const suite = JSON.parse(fs.readFileSync(SUITE_PATH, "utf8"));
  const scenarios = (suite.scenarios || []).filter((s) => !opts.filter || s.id.includes(opts.filter));

  const tok = resolveClusterToken();
  const authHeaders = tok ? { "X-Cluster-Token": tok } : {};
  const clusterHealth = await fetch(`${opts.clusterAgentUrl}/api/status`, { headers: authHeaders }).then((r) => r.json()).catch(() => null);
  const kgHealth = await fetch(`${opts.clusterAgentUrl}/knowledge-graph/api/health`, { headers: authHeaders }).then((r) => r.json()).catch(() => null);
  if (!clusterHealth || (!clusterHealth.ok && !clusterHealth.nodeId && !clusterHealth.nodes)) {
    console.error(`[eval:g2] Cluster Agent unavailable at ${opts.clusterAgentUrl}`);
    process.exit(1);
  }
  if (!kgHealth || !kgHealth.ok) {
    console.error(`[eval:g2] Knowledge Graph unavailable via ${opts.clusterAgentUrl}/knowledge-graph/api/health`);
    process.exit(1);
  }

  const tmpPc = fs.mkdtempSync(path.join(os.tmpdir(), "eval-g2-pc-"));
  const tmpEc = fs.mkdtempSync(path.join(os.tmpdir(), "eval-g2-ec-"));

  // Safe fetch wrapper: lets real Router & KG run, mocks Kokoro TTS & smart-home writes
  const realFetch = global.fetch;
  let ecPort = 0;
  const safePcFetch = async (url, reqOpts = {}) => {
    const u = String(url);
    if (ecPort && u.includes(`:${ecPort}/even-caster`)) {
      return realFetch(url, reqOpts);
    }
    if (u.includes("/v1/audio/speech")) {
      return { ok: false, status: 503 };
    }
    if (u.includes("/api/agy/voice-command")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, matched: false }) };
    }
    return realFetch(url, reqOpts);
  };

  let pcApp;
  let ecApp;
  let sseMon;

  try {
    pcApp = createPocketCallApp({
      port: 0,
      disableMqtt: true,
      disableReconcile: true,
      clusterAgentUrl: opts.clusterAgentUrl,
      dataDir: tmpPc,
      fetchFn: safePcFetch,
    });
    const pcInfo = await pcApp.start();
    const pcUrl = `http://127.0.0.1:${pcInfo.port}${pcInfo.basePath}`;

    ecApp = createEvenCasterApp({
      port: 0,
      dataDir: tmpEc,
      disableMqtt: true,
      disablePollers: true,
      disableCallBridge: false,
      clusterAgentUrl: opts.clusterAgentUrl,
      pocketCallUrl: pcUrl,
      kgUrl: `${opts.clusterAgentUrl}/knowledge-graph`,
      minPopupGapMs: 0,
      dedupeWindowMs: 180000,
    });
    const ecInfo = await ecApp.start();
    ecPort = ecInfo.port;
    const ecUrl = `http://127.0.0.1:${ecInfo.port}${ecInfo.basePath}`;

    if (pcApp.endpointResolver && typeof pcApp.endpointResolver.overrideDefaults === "function") {
      pcApp.endpointResolver.overrideDefaults({ evenCasterUrl: ecUrl });
    }

    sseMon = startSseMonitor(`${ecUrl}/api/hud/stream`);
    await new Promise((r) => setTimeout(r, 150));

    const judge = opts.noJudge ? null : createJudge({ mode: "auto", timeoutMs: 40000 });
    const results = [];

    console.log(`\n[eval:g2] Running ${scenarios.length} live G2 scenarios (Cluster + KG + Real LLM)...\n`);

    for (const sc of scenarios) {
      // Fresh workflow mode + clear call state per scenario
      await fetch(`${ecUrl}/api/workflows/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: sc.mode === "copilot" ? "copilot" : "call" }),
      });
      if (sc.mode === "copilot") {
        await fetch(`${ecUrl}/api/display`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clear: true }),
        });
      } else {
        await fetch(`${ecUrl}/api/call/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: sc.title }),
        });
      }

      const turnsOut = [];
      let allDetPass = true;

      for (const tSpec of sc.turns || []) {
        const frameStartIdx = sseMon.stateFrames.length;
        const evStartIdx = sseMon.customEvents.length;
        const t0 = Date.now();

        const turnRes = await fetch(`${ecUrl}/api/voice/text`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: tSpec.user }),
        }).then((r) => r.json());

        // Allow any debounced Pocket Call sync to settle on call turns
        if (sc.mode === "call") {
          await new Promise((r) => setTimeout(r, 850));
        } else {
          await new Promise((r) => setTimeout(r, 60));
        }

        const latencyMs = Date.now() - t0;
        const framesSlice = sseMon.stateFrames.slice(frameStartIdx);
        const evSlice = sseMon.customEvents.slice(evStartIdx);
        const det = evaluateDeterministicTurn(sc, tSpec, turnRes, framesSlice, evSlice);
        if (!det.passed) allDetPass = false;

        turnsOut.push({
          userText: tSpec.user,
          expect: tSpec.expect || "",
          assistantText: turnRes.silent
            ? "(Stayed SILENT — lenses left clear)"
            : String(
                turnRes.tip ||
                  turnRes.reply ||
                  turnRes.text ||
                  (turnRes.listeningPaused
                    ? "(Voice control: Paused listening silently)"
                    : turnRes.listeningControl === "resume"
                      ? "(Voice control: Resumed live transcript)"
                      : "(Action completed)")
              ),
          latencyMs,
          raw: turnRes,
          deterministic: det,
        });
      }

      const scRecord = {
        id: sc.id,
        suite: suite.suite,
        mode: sc.mode,
        title: sc.title,
        tags: sc.tags || [],
        turns: turnsOut,
        passed: allDetPass,
      };

      if (judge) {
        scRecord.judge = await judge.scoreScenario(scRecord, "even-ai").catch(() => null);
      }

      const avgLat = Math.round(turnsOut.reduce((a, b) => a + b.latencyMs, 0) / Math.max(1, turnsOut.length));
      const judgeStr = scRecord.judge ? `${scRecord.judge.composite.toFixed(2)}/5` : "n/a";
      const mark = scRecord.passed ? "PASS" : "FAIL";
      console.log(`  [${mark}] ${sc.id.padEnd(32)} mode=${sc.mode.padEnd(7)} lat=${String(avgLat).padStart(5)}ms  judge=${judgeStr}`);
      for (const t of turnsOut) {
        if (!t.deterministic.passed) {
          for (const v of t.deterministic.violations) {
            console.log(`     -> FAIL [${v.code}]: ${v.message}`);
          }
        }
      }
      results.push(scRecord);
    }

    const silenceScenarios = results.filter((r) => r.tags.includes("silence_precision"));
    const silencePassed = silenceScenarios.filter((r) => r.passed).length;
    const recallScenarios = results.filter((r) => r.tags.includes("kg_recall"));
    const recallPassed = recallScenarios.filter((r) => r.passed).length;
    const callScenarios = results.filter((r) => r.mode === "call");
    const callPassed = callScenarios.filter((r) => r.passed).length;
    const totalPassed = results.filter((r) => r.passed).length;
    const flashViolations = results.reduce(
      (n, r) => n + r.turns.reduce((m, t) => m + t.deterministic.violations.filter((v) => v.code === "scene_flash").length, 0),
      0
    );

    const runPayload = {
      runId: `g2_${Date.now()}`,
      startedAt: new Date().toISOString(),
      suite: suite.suite,
      scenarios: results,
      metrics: {
        totalScenarios: results.length,
        totalPassed,
        callPassRate: callScenarios.length ? callPassed / callScenarios.length : 1,
        silencePrecision: silenceScenarios.length ? silencePassed / silenceScenarios.length : 1,
        kgRecall: recallScenarios.length ? recallPassed / recallScenarios.length : 1,
        flashViolations,
      },
    };

    let saved = null;
    try {
      saved = saveRunArtifacts(runPayload, REPO_ROOT);
    } catch {}

    console.log("\n=== Even G2 Platform Live Eval Scorecard ===");
    console.log(`  Total Passed      : ${totalPassed}/${results.length}`);
    console.log(`  Polly Call Pass   : ${callPassed}/${callScenarios.length}`);
    console.log(`  Co-Pilot Silence  : ${silencePassed}/${silenceScenarios.length} (${Math.round(runPayload.metrics.silencePrecision * 100)}%)`);
    console.log(`  Co-Pilot KG Recall: ${recallPassed}/${recallScenarios.length} (${Math.round(runPayload.metrics.kgRecall * 100)}%)`);
    console.log(`  Zero-Flash Issues : ${flashViolations}`);
    if (saved && saved.reviewPath) {
      console.log(`  Report            : ${saved.reviewPath}`);
    }

    if (opts.strict && totalPassed < results.length) {
      process.exitCode = 1;
    }
  } finally {
    if (sseMon) await sseMon.close().catch(() => {});
    if (ecApp) await ecApp.stop().catch(() => {});
    if (pcApp) await pcApp.stop().catch(() => {});
    fs.rmSync(tmpPc, { recursive: true, force: true });
    fs.rmSync(tmpEc, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[eval:g2] Fatal error:", err);
  process.exit(1);
});
