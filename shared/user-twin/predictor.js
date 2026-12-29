"use strict";

const os = require("os");
const { classifyDomain, REACTION_CLASSES } = require("./miner");
const { retrieveSimilar, cosineSimilarity, tokenize } = require("./store");
const { BASELINE_DOMAIN_RULES } = require("./playbook");
const { resolveDriver, parseJsonLoose, resolveModelTier } = require("../agent-harness");
const { spawn } = require("child_process");

function trimText(text, maxLen = 220) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1).trimEnd()}…`;
}

function getDomainGuidance(playbook, domain) {
  const domObj = playbook && playbook.domains && playbook.domains[domain];
  if (domObj && Array.isArray(domObj.firstTryExpectations) && domObj.firstTryExpectations.length) {
    return {
      expectations: domObj.firstTryExpectations.slice(0, 4),
      avoid: Array.isArray(domObj.avoid) ? domObj.avoid.slice(0, 3) : [],
    };
  }
  return {
    expectations: BASELINE_DOMAIN_RULES[domain] || BASELINE_DOMAIN_RULES.general,
    avoid: playbook && Array.isArray(playbook.globalRules) ? playbook.globalRules.slice(0, 2) : [],
  };
}

/**
 * Fast turn-start anticipator for PreInvocation (invocationNum === 0).
 */
async function anticipate({
  userRequest,
  surface = "agy_cli",
  db = null,
  playbook = null,
  localAi = null,
  embedModel = "nomic-embed-text",
  topK = 4,
} = {}) {
  const cleanReq = String(userRequest || "").trim();
  if (!cleanReq) return { domain: "general", brief: "", examples: [] };

  const domain = classifyDomain(cleanReq);
  const guidance = getDomainGuidance(playbook, domain);

  let queryVector = null;
  if (localAi && typeof localAi.embed === "function") {
    try {
      const emb = await localAi.embed(`[${domain}] Request: ${cleanReq.slice(0, 420)}`, {
        model: embedModel,
        timeoutMs: 800,
      });
      if (emb && emb.ok && Array.isArray(emb.vector)) queryVector = emb.vector;
    } catch {}
  }

  let examples = [];
  if (db) {
    examples = retrieveSimilar(db, {
      queryText: cleanReq,
      queryVector,
      domain,
      topK,
      onlyPushback: true,
    });
  }

  const lines = [
    `<user-twin-brief domain="${domain}" surface="${surface}">`,
    `User Twin Guidance (derived from past sessions to get it right on the first try):`,
    ...guidance.expectations.slice(0, 3).map((e) => `- Expect: ${e}`),
  ];

  const relevantExamples = examples.filter((ex) => ex.score >= 0.14).slice(0, 3);
  if (relevantExamples.length) {
    lines.push("Relevant past corrections from this user on similar tasks:");
    for (const ex of relevantExamples) {
      lines.push(`- [${ex.domain}/${ex.reactionClass}] "${trimText(ex.actualUserReply, 150)}"`);
    }
  }

  lines.push("</user-twin-brief>");
  const brief = lines.join("\n").slice(0, 1400);

  return {
    domain,
    brief,
    examples: relevantExamples.map((e) => ({ pairId: e.pairId, score: e.score, reply: trimText(e.actualUserReply, 120) })),
  };
}

function detectDraftDefects(userRequest, assistantDraft, domain) {
  const req = String(userRequest || "").toLowerCase();
  const draft = String(assistantDraft || "").toLowerCase();
  const blindSpots = [];
  const suggestedFixes = [];

  if (/\b(todo|fixme|stub|coming soon|not implemented yet|left as an exercise)\b/.test(draft)) {
    blindSpots.push("Draft appears to contain unfinished stub/TODO markers instead of a complete solution.");
    suggestedFixes.push("Complete the implementation rather than leaving stubs.");
  }

  if (domain === "cad" && /\b(design|model|build|print|box|mount|collar|bracket|case|cover)\b/.test(req)) {
    if (!/\b(print_kit|dfm|cad-print-check|split|peg|socket|support-free|clearance|tolerance)\b/.test(draft)) {
      blindSpots.push("CAD draft does not confirm printability/DFM split or physical fit tolerance.");
      suggestedFixes.push("Confirm support-free splitting/clearances and run cad-print-check before reporting done.");
    }
  }

  if (/\b(down|broken|not working|offline|error|bug|fail|crash|stuck)\b/.test(req)) {
    if (/\b(workaround|temporarily|manual|you can run|try restarting|restart it yourself)\b/.test(draft) && !/\b(verified|fixed|online|200|healthy|passing)\b/.test(draft)) {
      blindSpots.push("User wants a permanent verified fix, not a manual workaround.");
      suggestedFixes.push("Verify the root cause fix end-to-end and report live health rather than suggesting manual steps.");
    }
  }

  if ((domain === "ui" || /\b(ui|mobile|layout|screen|button|css)\b/.test(req)) && /\b(updated|changed|added|redesigned)\b/.test(draft)) {
    if (!/\b(mobile|viewport|smoke|playwright|screenshot|verified|keyboard|focus)\b/.test(draft)) {
      blindSpots.push("UI change does not mention mobile/visual or Playwright smoke verification.");
      suggestedFixes.push("Verify mobile layout/focus and run UI smoke check before concluding.");
    }
  }

  if (/\b(skill|skills|automate|enshrine|never again|every time)\b/.test(req) && !/\b(skill\.md|hooks\.json|script|gate|audit)\b/.test(draft)) {
    blindSpots.push("User asked to codify/automate this behavior, but draft does not mention updating skills, scripts, or hooks.");
    suggestedFixes.push("Enshrine the lesson into the relevant SKILL.md, script, or gate.");
  }

  if (draft.length > 2200 && /\b(summary|concise|brief|quick)\b/.test(req)) {
    blindSpots.push("Draft is lengthy relative to a request expecting concise direct output.");
    suggestedFixes.push("Trim boilerplate and lead directly with results.");
  }

  return { blindSpots, suggestedFixes };
}

function runHeuristicPrediction({ userRequest, assistantDraft, domain, neighbors, playbook }) {
  const t0 = Date.now();
  const { blindSpots, suggestedFixes } = detectDraftDefects(userRequest, assistantDraft, domain);

  let pushWeight = 0;
  let totalWeight = 0;
  const classWeights = new Map();
  let bestNeighbor = neighbors[0] || null;

  for (const n of neighbors) {
    const w = Math.max(0.05, Number(n.score) || 0.05);
    totalWeight += w;
    if (n.isPushback) pushWeight += w;
    classWeights.set(n.reactionClass, (classWeights.get(n.reactionClass) || 0) + w);
  }

  const neighborPushRatio = totalWeight > 0 ? pushWeight / totalWeight : 0.3;
  const defectBoost = blindSpots.length > 0 ? Math.min(0.65, 0.38 + (blindSpots.length - 1) * 0.18) : 0;

  // Domain base pushback prior from playbook
  const domStat = playbook && playbook.domains && playbook.domains[domain];
  const domainPrior = domStat && typeof domStat.pushbackRate === "number" ? domStat.pushbackRate : 0.35;

  const pushScore = Math.min(0.98, 0.48 * neighborPushRatio + 0.27 * domainPrior + defectBoost);
  const isPushback = pushScore >= 0.42 || blindSpots.length >= 1;

  let topClass = isPushback ? "pushback_quality" : "approve_ship";
  let topWeight = -1;
  for (const [cls, w] of classWeights.entries()) {
    const clsIsPush = cls.startsWith("pushback") || cls === "redirect_scope";
    if (clsIsPush === isPushback && w > topWeight) {
      topWeight = w;
      topClass = cls;
    }
  }
  if (blindSpots.length >= 1 && !topClass.startsWith("pushback")) {
    topClass = "pushback_quality";
  }

  const confidence = Number(
    Math.max(0.45, Math.min(0.94, isPushback ? pushScore : 1 - pushScore + 0.15)).toFixed(3)
  );
  const needsRevision = isPushback && (blindSpots.length > 0 || pushScore >= 0.65);

  const predictedUserReply = blindSpots.length
    ? `Wait — ${blindSpots[0]} ${suggestedFixes[0] || "Can we fix that properly?"}`
    : bestNeighbor
      ? trimText(bestNeighbor.actualUserReply, 200)
      : isPushback
        ? "This still needs a cleaner permanent fix and live verification before shipping."
        : "Looks good, go ahead and ship it.";

  return {
    ok: true,
    backend: "heuristic",
    domain,
    reaction: topClass,
    isPushback,
    needsRevision,
    confidence,
    predictedUserReply,
    blindSpots,
    suggestedFixes,
    citedPairIds: neighbors.slice(0, 3).map((n) => n.pairId),
    latencyMs: Date.now() - t0,
  };
}

function runAgyPromptJson({ prompt, model = resolveModelTier("json"), jsonSchema = null, timeoutMs = 25000 }) {
  const driver = resolveDriver(null);
  const resolved = driver.resolveBinary({ homeDir: os.homedir() });
  if (!resolved) return Promise.resolve({ ok: false, data: null, error: "AGY CLI unavailable" });

  const built =
    typeof driver.buildJsonPromptArgs === "function"
      ? driver.buildJsonPromptArgs({ prompt, model, jsonSchema, effort: null, mode: "plan" })
      : { args: driver.buildChatArgs({ prompt, model, mode: "plan" }), cleanup: null };
  const args = Array.isArray(built) ? built : built.args;
  const cleanup = built && typeof built.cleanup === "function" ? built.cleanup : null;

  return new Promise((resolve) => {
    const childEnv =
      typeof driver.buildChildEnv === "function"
        ? { ...driver.buildChildEnv({ homeDir: os.homedir() }), POCKET_CLOUD_SUPPRESS_PUSH: "1", POCKET_CLOUD_TWIN_DISABLED: "1" }
        : { ...process.env, POCKET_CLOUD_AGY: "1", POCKET_CLOUD_SUPPRESS_PUSH: "1", POCKET_CLOUD_TWIN_DISABLED: "1" };

    const child = spawn(resolved.bin, args, {
      cwd: os.tmpdir(),
      stdio: ["ignore", "pipe", "pipe"],
      shell: Boolean(resolved.useShell),
      env: childEnv,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cleanup) {
        try { cleanup(); } catch {}
      }
      resolve(res);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish({ ok: false, data: null, error: `AGY timeout (${timeoutMs}ms)` });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr = (stderr + d.toString("utf8")).slice(-400); });
    child.on("error", (err) => finish({ ok: false, data: null, error: err.message }));
    child.on("close", (code) => {
      const parsedOut =
        typeof driver.parseJsonPromptOutput === "function"
          ? driver.parseJsonPromptOutput(stdout)
          : { data: parseJsonLoose(stdout), error: null };
      if (code === 0 && parsedOut && parsedOut.data) {
        finish({ ok: true, data: parsedOut.data });
      } else {
        finish({ ok: false, data: null, error: (parsedOut && parsedOut.error) || stderr.trim() || `exit ${code}` });
      }
    });
  });
}

function normalizeLlmPrediction(raw, { backend, domain, neighbors, latencyMs, heuristicFallback }) {
  const validReactions = new Set(REACTION_CLASSES);
  const reaction = validReactions.has(raw.reaction)
    ? raw.reaction
    : raw.isPushback
      ? "pushback_quality"
      : heuristicFallback.reaction;

  const isPushback =
    typeof raw.isPushback === "boolean"
      ? raw.isPushback
      : reaction.startsWith("pushback") || reaction === "redirect_scope";

  const confidenceNum = Number(raw.confidence);
  const confidence = Number.isFinite(confidenceNum)
    ? Number(Math.max(0.05, Math.min(0.99, confidenceNum)).toFixed(3))
    : heuristicFallback.confidence;

  const blindSpots = Array.isArray(raw.blindSpots)
    ? raw.blindSpots.map((s) => String(s).trim()).filter(Boolean).slice(0, 5)
    : heuristicFallback.blindSpots;
  const suggestedFixes = Array.isArray(raw.suggestedFixes)
    ? raw.suggestedFixes.map((s) => String(s).trim()).filter(Boolean).slice(0, 5)
    : heuristicFallback.suggestedFixes;

  const needsRevision =
    typeof raw.needsRevision === "boolean" ? raw.needsRevision : isPushback && (blindSpots.length > 0 || confidence >= 0.72);

  const predictedUserReply = String(raw.predictedUserReply || "").trim() || heuristicFallback.predictedUserReply;

  return {
    ok: true,
    backend,
    domain,
    reaction,
    isPushback,
    needsRevision,
    confidence,
    predictedUserReply: trimText(predictedUserReply, 400),
    blindSpots,
    suggestedFixes,
    citedPairIds: neighbors.slice(0, 4).map((n) => n.pairId),
    latencyMs,
  };
}

/**
 * Predict how the user will respond to a candidate assistant draft.
 */
async function predictResponse({
  userRequest,
  assistantDraft,
  recentTurns = [],
  surface = "agy_cli",
  domain = "",
  db = null,
  playbook = null,
  localAi = null,
  backend = "agy",
  ollamaModel = "qwen2.5:3b",
  embedModel = "nomic-embed-text",
  agyModel = resolveModelTier("json"),
  maxTimestamp = null,
  excludeSessionId = null,
  topK = 4,
  timeoutMs = 20000,
} = {}) {
  const t0 = Date.now();
  const cleanReq = String(userRequest || "").trim();
  const cleanDraft = String(assistantDraft || "").trim();
  const resolvedDomain = domain || classifyDomain(`${cleanReq}\n${cleanDraft}`);

  let queryVector = null;
  if (localAi && typeof localAi.embed === "function" && backend !== "heuristic") {
    try {
      const emb = await localAi.embed(`[${resolvedDomain}] Request: ${cleanReq.slice(0, 420)}\nDraft: ${cleanDraft.slice(0, 420)}`, {
        model: embedModel,
        timeoutMs: 800,
      });
      if (emb && emb.ok && Array.isArray(emb.vector)) queryVector = emb.vector;
    } catch {}
  }

  const neighbors = db
    ? retrieveSimilar(db, {
        queryText: `${cleanReq} ${cleanDraft.slice(0, 500)}`,
        queryVector,
        domain: resolvedDomain,
        topK,
        maxTimestamp,
        excludeSessionId,
      })
    : [];

  const heuristicRes = runHeuristicPrediction({
    userRequest: cleanReq,
    assistantDraft: cleanDraft,
    domain: resolvedDomain,
    neighbors,
    playbook,
  });

  if (backend === "heuristic") {
    return heuristicRes;
  }

  const guidance = getDomainGuidance(playbook, resolvedDomain);
  const isAgy = backend === "agy";
  const exLimit = isAgy ? 3 : 2;
  const exChar = isAgy ? 160 : 95;
  const examplesBlock = neighbors.length
    ? neighbors
        .slice(0, exLimit)
        .map(
          (n, i) =>
            `${i + 1}) [${n.reactionClass}] Req: ${trimText(n.userRequest, exChar)} | Draft: ${trimText(n.assistantDraft, exChar)} -> User: ${trimText(n.actualUserReply, exChar)}`
        )
        .join("\n")
    : "(none)";

  const recentBlock =
    Array.isArray(recentTurns) && recentTurns.length
      ? `Recent: ${recentTurns.slice(-2).map((t) => `${t.role}:${trimText(t.text, isAgy ? 120 : 70)}`).join(" | ")}\n`
      : "";

  const systemPrompt = isAgy
    ? `You are the calibrated User Twin predictor for a pragmatic builder running Pocket Cloud (Android cluster, 3D printing/CAD, video studio, smart home, mobile web UI).
Be realistic and calibrated: do NOT flag pushback if the assistant draft genuinely solved the request, verified the outcome, and followed domain expectations. DO flag pushback if the draft offered a band-aid workaround, skipped printability/verification, left unfinished stubs, or missed what the user asked for.
Return STRICT JSON only:
{"reaction":"approve_ship|pushback_quality|pushback_bug_or_broken|redirect_scope|clarify_or_answer|new_task_followup","isPushback":bool,"needsRevision":bool,"confidence":0.0-1.0,"predictedUserReply":"1-2 sentences in user voice","blindSpots":[],"suggestedFixes":[]}`
    : `Predict user reaction for Pocket Cloud builder (pragmatic, rejects band-aids, fake tests, unsplit 3D prints). Return STRICT JSON only:
{"reaction":"approve_ship|pushback_quality|pushback_bug_or_broken|redirect_scope|clarify_or_answer|new_task_followup","isPushback":bool,"needsRevision":bool,"confidence":0.0-1.0,"predictedUserReply":"short","blindSpots":[],"suggestedFixes":[]}`;

  const userPrompt = `Domain: ${resolvedDomain} (${surface})
Expect: ${guidance.expectations.slice(0, isAgy ? 3 : 2).map((e) => trimText(e, isAgy ? 160 : 110)).join(" ; ")}
Past:\n${examplesBlock}
${recentBlock}Req: ${trimText(cleanReq, isAgy ? 450 : 260)}
Draft: ${trimText(cleanDraft, isAgy ? 800 : 420)}`;

  if (backend === "agy") {
    const agyRes = await runAgyPromptJson({
      prompt: `${systemPrompt}\n\n${userPrompt}`,
      model: agyModel,
      timeoutMs: Math.max(timeoutMs, 20000),
    });
    if (agyRes.ok && agyRes.data) {
      return normalizeLlmPrediction(agyRes.data, {
        backend: "agy",
        domain: resolvedDomain,
        neighbors,
        latencyMs: Date.now() - t0,
        heuristicFallback: heuristicRes,
      });
    }
    return {
      ...heuristicRes,
      fallbackFrom: backend,
      latencyMs: Date.now() - t0,
    };
  }

  if (localAi && typeof localAi.extractJson === "function") {
    const llmRes = await localAi.extractJson({
      system: systemPrompt,
      prompt: userPrompt,
      model: ollamaModel,
      timeoutMs: Math.max(timeoutMs, 35000),
      options: { num_predict: 110, temperature: 0.1 },
    });
    if (llmRes.ok && llmRes.data) {
      return normalizeLlmPrediction(llmRes.data, {
        backend: "local",
        domain: resolvedDomain,
        neighbors,
        latencyMs: Date.now() - t0,
        heuristicFallback: heuristicRes,
      });
    }
  }

  return {
    ...heuristicRes,
    fallbackFrom: backend,
    latencyMs: Date.now() - t0,
  };
}

function computeTokenF1(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (!ta.length || !tb.length) return 0;
  const setA = new Set(ta);
  const setB = new Set(tb);
  let overlap = 0;
  for (const w of setA) if (setB.has(w)) overlap++;
  const prec = overlap / setA.size;
  const rec = overlap / setB.size;
  return prec + rec > 0 ? Number(((2 * prec * rec) / (prec + rec)).toFixed(3)) : 0;
}

module.exports = {
  anticipate,
  predictResponse,
  detectDraftDefects,
  runHeuristicPrediction,
  normalizeLlmPrediction,
  computeTokenF1,
  cosineSimilarity,
};
