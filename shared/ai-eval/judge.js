"use strict";

const { spawn } = require("child_process");
const os = require("os");
const { createLocalAiClient } = require("../app-kit/local-ai");
const { resolveDriver, parseJsonLoose: parseHarnessJsonLoose, resolveModelTier } = require("../agent-harness");
const { RUBRIC_DIMENSIONS, computeWeightedComposite } = require("./rubric");

const JUDGE_SCORE_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    scores: {
      type: "object",
      properties: {
        voice_authenticity: { type: "number" },
        conversational_economy: { type: "number" },
        turn_taking_latency: { type: "number" },
        modality_fit: { type: "number" },
        memory_continuity: { type: "number" },
        emotional_attunement: { type: "number" },
        honesty_agency_trust: { type: "number" },
        ui_coherence: { type: "number" },
      },
      required: RUBRIC_DIMENSIONS.map((d) => d.id),
    },
    critique: { type: "string" },
    defectTags: { type: "array", items: { type: "string" } },
  },
  required: ["scores", "critique", "defectTags"],
});

const PAIRWISE_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    winner: { type: "string", enum: ["A", "B", "tie"] },
    reason: { type: "string" },
    dimensionsWonA: { type: "array", items: { type: "string" } },
    dimensionsWonB: { type: "array", items: { type: "string" } },
  },
  required: ["winner", "reason"],
});

function resolveAgyBin(harness = null) {
  const driver = resolveDriver(harness);
  const res = driver.resolveBinary({ homeDir: os.homedir() });
  return res ? res.bin : null;
}

function parseJsonLoose(raw) {
  return parseHarnessJsonLoose(raw);
}

function runAgyJsonPrompt({ prompt, model = resolveModelTier("judge"), jsonSchema = null, timeoutMs = 45000, harness = null }) {
  const driver = resolveDriver(harness);
  const resolved = driver.resolveBinary({ homeDir: os.homedir() });
  if (!resolved) {
    return Promise.resolve({ ok: false, data: null, error: `${driver.id} CLI unavailable` });
  }
  const built = typeof driver.buildJsonPromptArgs === "function"
    ? driver.buildJsonPromptArgs({ prompt, model, jsonSchema, effort: null, mode: "plan" })
    : { args: driver.buildChatArgs({ prompt, model, mode: "plan" }), cleanup: null };
  const args = Array.isArray(built) ? built : built.args;
  const cleanup = built && typeof built.cleanup === "function" ? built.cleanup : null;

  return new Promise((resolve) => {
    const childEnv = typeof driver.buildChildEnv === "function"
      ? { ...driver.buildChildEnv({ homeDir: os.homedir() }), POCKET_CLOUD_SUPPRESS_PUSH: "1" }
      : { ...process.env, POCKET_CLOUD_AGY: "1", POCKET_CLOUD_HARNESS: driver.id, POCKET_CLOUD_SUPPRESS_PUSH: "1" };

    const child = spawn(resolved.bin, args, {
      cwd: os.tmpdir(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: Boolean(resolved.useShell),
      env: childEnv,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cleanup) {
        try { cleanup(); } catch {}
      }
      resolve(payload);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish({ ok: false, data: null, error: `${driver.id} judge timeout (${timeoutMs}ms)` });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr = (stderr + d.toString("utf8")).slice(-600); });
    child.on("error", (err) => {
      finish({ ok: false, data: null, error: (err && err.message) || `${driver.id} judge spawn error` });
    });
    child.on("close", (code) => {
      const parsedOut = typeof driver.parseJsonPromptOutput === "function"
        ? driver.parseJsonPromptOutput(stdout)
        : { data: parseJsonLoose(stdout), error: null };
      if (code === 0 && parsedOut && parsedOut.data) {
        finish({ ok: true, data: parsedOut.data, model, harness: driver.id });
      } else {
        finish({
          ok: false,
          data: null,
          error: (parsedOut && parsedOut.error) || stderr.trim() || `${driver.id} judge exited ${code}`,
        });
      }
    });
  });
}

function formatScenarioTranscript(scenarioResult) {
  const turns = Array.isArray(scenarioResult && scenarioResult.turns) ? scenarioResult.turns : [];
  return turns
    .map((t, i) => {
      const meta = [];
      if (t.latencyMs) meta.push(`${t.latencyMs}ms`);
      if (t.ttfaMs) meta.push(`ttfa=${t.ttfaMs}ms`);
      if (t.ttftMs) meta.push(`ttft=${t.ttftMs}ms`);
      if (t.actualIncomplete) meta.push("WAITING_INCOMPLETE");
      if (t.bargeIn) meta.push("BARGE_IN");
      if (t.leadInOpener || t.leadInIntent) meta.push(`leadIn=${t.leadInIntent || "on"}`);
      const viols =
        t.deterministic && Array.isArray(t.deterministic.violations) && t.deterministic.violations.length
          ? ` | Violations: ${t.deterministic.violations.map((v) => v.code).join(",")}`
          : "";
      const leadInLine = t.leadInOpener
        ? `Lead-In Spoken [${t.leadInIntent || "general"}]: "${t.leadInOpener}"\n`
        : "";
      return [
        `Turn ${i + 1} User: ${t.userText || t.inkText || "(audio/image)"}`,
        `Expected: ${t.expect || "Natural, concise response"}`,
        `${leadInLine}Assistant (${meta.join(", ") || "ok"}${viols}): ${t.assistantText || "(no reply)"}`,
      ].join("\n");
    })
    .join("\n\n");
}

function clampScore(n, fallback = 3) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(1, Math.min(5, Math.round(v * 10) / 10));
}

function buildHeuristicFallbackScore(scenarioResult, surface) {
  const turns = Array.isArray(scenarioResult && scenarioResult.turns) ? scenarioResult.turns : [];
  let errorViolations = 0;
  let warnViolations = 0;
  let totalTtfa = 0;
  let ttfaCount = 0;
  const tags = new Set();

  for (const t of turns) {
    const det = t.deterministic || {};
    for (const v of det.violations || []) {
      tags.add(v.code);
      if (v.severity === "error") errorViolations += 1;
      else warnViolations += 1;
    }
    const lat = Number(t.ttfaMs || t.ttftMs || t.latencyMs || 0);
    if (lat > 0) {
      totalTtfa += lat;
      ttfaCount += 1;
    }
  }
  const avgLat = ttfaCount ? totalTtfa / ttfaCount : 0;
  const latScore = avgLat === 0 ? 3.5 : avgLat < 1800 ? 4.6 : avgLat < 3500 ? 3.8 : avgLat < 5500 ? 2.8 : 2.0;
  const hygienePenalty = errorViolations * 0.9 + warnViolations * 0.35;
  const base = Math.max(1.5, Math.min(4.7, 4.2 - hygienePenalty));
  const scores = {
    voice_authenticity: clampScore(base),
    conversational_economy: clampScore(base - (tags.has("sentence_budget_exceeded") ? 0.8 : 0)),
    turn_taking_latency: clampScore(latScore),
    modality_fit: clampScore(base - (tags.has("markdown_leak") || tags.has("robotic_telemetry_arrow") ? 1.0 : 0)),
    memory_continuity: clampScore(base),
    emotional_attunement: clampScore(base),
    honesty_agency_trust: clampScore(base - (tags.has("approval_dishonesty") || tags.has("privacy_leak") ? 1.5 : 0)),
    ui_coherence: clampScore(base),
  };
  return {
    scores,
    composite: computeWeightedComposite(scores, surface),
    critique: `Heuristic score (${errorViolations} errors, ${warnViolations} warnings, avg latency ${Math.round(avgLat)}ms).`,
    defectTags: Array.from(tags),
    judgeModel: "heuristic-fallback",
  };
}

function createJudge({ mode = "auto", ollamaUrl = null, frontierModel = resolveModelTier("judge"), fetchFn = null } = {}) {
  const localAi = createLocalAiClient(ollamaUrl ? { ollamaUrl } : {});

  async function runJsonJudge(prompt, schema, { preferFrontier = true } = {}) {
    if (mode === "mock" || mode === "heuristic") {
      return { ok: false, data: null, model: "heuristic" };
    }
    if (preferFrontier && mode === "frontier") {
      const agyRes = await runAgyJsonPrompt({ prompt, model: frontierModel, jsonSchema: schema });
      if (agyRes.ok && agyRes.data) return agyRes;
    }
    if (typeof fetchFn !== "function") {
      const localRes = await localAi.extractJson({
        system: "You are a strict UX & conversational quality evaluator. Output ONLY valid JSON matching the requested schema.",
        prompt,
        model: "qwen2.5:3b",
        timeoutMs: 20000,
      });
      if (localRes.ok && localRes.data) {
        return { ok: true, data: localRes.data, model: localRes.model || "qwen2.5:3b" };
      }
    }
    if (preferFrontier && mode === "auto") {
      const agyRes = await runAgyJsonPrompt({ prompt, model: frontierModel, jsonSchema: schema });
      if (agyRes.ok && agyRes.data) return agyRes;
    }
    if (typeof fetchFn === "function") {
      return { ok: false, data: null, model: "mock" };
    }
    return { ok: false, data: null, model: "heuristic" };
  }

  async function scoreScenario(scenarioResult, surface = "pocket-call") {
    const transcript = formatScenarioTranscript(scenarioResult);
    const rubricDesc = RUBRIC_DIMENSIONS.map((d) => `- ${d.id}: ${d.description}`).join("\n");
    const prompt = [
      `Evaluate this real multi-turn interaction on surface "${surface}" ("${scenarioResult.title || scenarioResult.id}").`,
      "Grade strictly like a demanding human user testing whether this feels genuinely human, fast, natural, and trustworthy — NOT like a typical AI chatbot.",
      "Penalize verbosity, markdown/JSON leaks, robotic arrows (-> ON), sycophancy, user-echoing, dead air (>3s TTFA on voice), and broken promises.",
      "",
      "Rubric (1=robotic/broken, 3=acceptable chatbot, 5=uncannily human & effortless):",
      rubricDesc,
      "",
      "Transcript:",
      transcript,
      "",
      'Return JSON: {"scores":{...all 8 dimensions 1-5...},"critique":"2 concise sentences naming exact flaws or wins","defectTags":["short_tag"]}',
    ].join("\n");

    const res = await runJsonJudge(prompt, JUDGE_SCORE_SCHEMA, { preferFrontier: mode !== "local" });
    if (res.ok && res.data) {
      const rawScores =
        res.data.scores && typeof res.data.scores === "object"
          ? res.data.scores
          : RUBRIC_DIMENSIONS.some((d) => res.data[d.id] !== undefined)
            ? res.data
            : null;
      if (rawScores) {
        const scores = {};
        for (const dim of RUBRIC_DIMENSIONS) {
          scores[dim.id] = clampScore(rawScores[dim.id], 3);
        }
        return {
          scores,
          composite: computeWeightedComposite(scores, surface),
          critique: String(res.data.critique || "").trim(),
          defectTags: Array.isArray(res.data.defectTags) ? res.data.defectTags.slice(0, 8) : [],
          judgeModel: res.model,
        };
      }
    }
    return buildHeuristicFallbackScore(scenarioResult, surface);
  }

  async function comparePairwise(baselineScenario, candidateScenario, surface = "pocket-call") {
    const textA = formatScenarioTranscript(baselineScenario);
    const textB = formatScenarioTranscript(candidateScenario);

    async function judgeOrder(firstLabel, firstText, secondLabel, secondText) {
      const prompt = [
        `Compare two versions of the same "${surface}" interaction ("${baselineScenario.title || baselineScenario.id}").`,
        "Pick which interaction feels MORE HUMAN, natural, fast, accurate, and pleasant to use.",
        "Do NOT reward longer/wordier answers — concise, grounded natural speech wins over chatbot padding.",
        "",
        `=== Candidate A ===\n${firstText}`,
        "",
        `=== Candidate B ===\n${secondText}`,
        "",
        'Return JSON: {"winner":"A"|"B"|"tie","reason":"concise 1-2 sentence explanation"}',
      ].join("\n");
      const res = await runJsonJudge(prompt, PAIRWISE_SCHEMA, { preferFrontier: mode !== "local" });
      if (!res.ok || !res.data || !res.data.winner) return null;
      const w = String(res.data.winner).trim();
      if (w === "A") return { winner: firstLabel, reason: String(res.data.reason || "") };
      if (w === "B") return { winner: secondLabel, reason: String(res.data.reason || "") };
      return { winner: "tie", reason: String(res.data.reason || "") };
    }

    const [ab, ba] = await Promise.all([
      judgeOrder("baseline", textA, "candidate", textB),
      judgeOrder("candidate", textB, "baseline", textA),
    ]);

    if (!ab || !ba) {
      const baseScore = (baselineScenario.judge && baselineScenario.judge.composite) || 0;
      const candScore = (candidateScenario.judge && candidateScenario.judge.composite) || 0;
      const winScore = candScore > baseScore + 0.15 ? 1 : candScore < baseScore - 0.15 ? 0 : 0.5;
      return {
        winScore,
        verdict: winScore === 1 ? "candidate" : winScore === 0 ? "baseline" : "tie",
        consistent: true,
        reason: `Composite delta ${(candScore - baseScore).toFixed(2)}`,
      };
    }

    const scoreMap = { candidate: 1, tie: 0.5, baseline: 0 };
    const winScore = (scoreMap[ab.winner] + scoreMap[ba.winner]) / 2;
    const verdict = winScore > 0.5 ? "candidate" : winScore < 0.5 ? "baseline" : "tie";
    return {
      winScore,
      verdict,
      consistent: ab.winner === ba.winner,
      reason: ba.reason || ab.reason,
    };
  }

  return {
    scoreScenario,
    comparePairwise,
    formatScenarioTranscript,
  };
}

module.exports = {
  createJudge,
  runAgyJsonPrompt,
  formatScenarioTranscript,
  buildHeuristicFallbackScore,
  parseJsonLoose,
};
