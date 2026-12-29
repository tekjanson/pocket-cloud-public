"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createLocalAiClient } = require("../app-kit/local-ai");
const { unwrapUserText, classifyReaction, classifyDomain, AUTOMATED_SESSION_RE } = require("./miner");
const {
  getDefaultDataDir,
  loadConfig,
  openStore,
  getMeta,
  setMeta,
  recordPrediction,
  resolveOpenPrediction,
} = require("./store");
const { loadPlaybook } = require("./playbook");
const { anticipate, predictResponse } = require("./predictor");

const WRAPPER_IGNORE_RE =
  /^(\[Cross-Surface Continuity Capsule\]|\[Surface handoff:|\[Live Pocket Call|You are Pocket Call|You are Tom Riddle|You are Riddle|You are Polly|You are Pocket Cloud AI|You are an asynchronous Pocket Call|You are executing an approved|Cluster & Knowledge Graph overview:|\[plan review\]|\[SUBAGENT|Task Title:|Score the following|Analyze the following)/i;

function shouldIgnoreHookPayload(payload = {}, env = process.env) {
  if (env.POCKET_CLOUD_TWIN_DISABLED === "1" || env.POCKET_CLOUD_SUPPRESS_PUSH === "1") {
    return true;
  }
  const cwd = String(payload.cwd || (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) || "");
  if (cwd === os.tmpdir() || path.basename(cwd) === "captures") {
    return true;
  }
  const rawLast = String(payload.lastUserInput || "").trim();
  const stripped = rawLast.replace(/^<USER_REQUEST>\s*/i, "").trim();
  if (WRAPPER_IGNORE_RE.test(stripped) || AUTOMATED_SESSION_RE.test(stripped)) {
    return true;
  }
  return false;
}

function extractLastTurnFromTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { userRequest: "", assistantDraft: "", recentTurns: [] };
  }
  let raw = "";
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return { userRequest: "", assistantDraft: "", recentTurns: [] };
  }

  const lines = raw.split("\n");
  const turns = [];
  for (const line of lines) {
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type === "USER_INPUT" && obj.source === "USER_EXPLICIT") {
      const txt = unwrapUserText(obj.content);
      if (txt) turns.push({ role: "user", text: txt });
    } else if (obj.type === "PLANNER_RESPONSE" && obj.content) {
      const txt = String(obj.content || "").trim();
      if (txt) turns.push({ role: "assistant", text: txt });
    }
  }

  let lastUserIdx = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) {
    return { userRequest: "", assistantDraft: "", recentTurns: turns.slice(-4) };
  }

  const userRequest = turns[lastUserIdx].text;
  const assistantParts = [];
  for (let i = lastUserIdx + 1; i < turns.length; i++) {
    if (turns[i].role === "assistant") assistantParts.push(turns[i].text);
  }
  const assistantDraft = assistantParts.length ? assistantParts[assistantParts.length - 1] : "";
  const recentTurns = turns.slice(Math.max(0, lastUserIdx - 3), lastUserIdx);

  return { userRequest, assistantDraft, recentTurns };
}

/**
 * Antigravity PreInvocation hook handler: resolves prior prediction calibration and injects turn-1 guidance.
 */
async function handlePreInvocation(payload = {}, opts = {}) {
  try {
    if (Number(payload.invocationNum) !== 0) {
      return {};
    }
    if (shouldIgnoreHookPayload(payload)) {
      return {};
    }

    const dataDir = opts.dataDir || getDefaultDataDir();
    const config = opts.config || loadConfig(dataDir);
    const cleanInput = unwrapUserText(payload.lastUserInput);
    if (!cleanInput) return {};

    let store;
    try {
      store = openStore(dataDir);
    } catch {
      return {};
    }

    try {
      // Online calibration: compare previous Stop prediction against this actual user follow-up
      if (payload.conversationId) {
        const actual = classifyReaction(cleanInput);
        resolveOpenPrediction(store.db, {
          conversationId: payload.conversationId,
          actualReply: cleanInput,
          actualReaction: actual.reactionClass,
          actualPushback: actual.isPushback,
          dataDir,
        });
      }

      if (config.mode === "off") {
        return {};
      }

      const convId = String(payload.conversationId || "").trim();
      const inputHash = crypto.createHash("sha1").update(cleanInput).digest("hex").slice(0, 16);
      if (convId) {
        const metaKey = `last_injected:${convId}`;
        if (getMeta(store.db, metaKey, "") === inputHash) {
          return {};
        }
        setMeta(store.db, metaKey, inputHash);
      }

      const playbook = opts.playbook !== undefined ? opts.playbook : loadPlaybook(dataDir);
      const localAi = opts.localAi !== undefined ? opts.localAi : createLocalAiClient();

      const ant = await anticipate({
        userRequest: cleanInput,
        surface: "agy_cli",
        db: store.db,
        playbook,
        localAi,
        embedModel: config.embedModel || "nomic-embed-text",
        topK: Number(config.preInvocationTopK) || 4,
      });

      if (!ant || !ant.brief) return {};
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: ant.brief,
            },
          },
        ],
      };
    } finally {
      try {
        store.db.close();
      } catch {}
    }
  } catch {
    return {};
  }
}

/**
 * Antigravity Stop hook handler: predicts user reaction to candidate draft and triggers at most 1 auto-revision.
 */
async function handleStop(payload = {}, opts = {}) {
  try {
    if (payload.continuationActive === true) {
      return {};
    }
    if (payload.fullyIdle === false) {
      return {};
    }
    if (payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") {
      return {};
    }
    if (shouldIgnoreHookPayload(payload)) {
      return {};
    }

    const dataDir = opts.dataDir || getDefaultDataDir();
    const config = opts.config || loadConfig(dataDir);
    if (config.mode === "off") {
      return {};
    }

    const extracted = extractLastTurnFromTranscript(payload.transcriptPath);
    const userRequest = extracted.userRequest || unwrapUserText(payload.lastUserInput);
    const assistantDraft = extracted.assistantDraft || String(opts.assistantDraft || "").trim();

    const minChars = Number(config.minDraftCharsForStopReview) || 140;
    if (!userRequest || !assistantDraft || assistantDraft.length < minChars) {
      return {};
    }

    let store;
    try {
      store = openStore(dataDir);
    } catch {
      return {};
    }

    try {
      const playbook = opts.playbook !== undefined ? opts.playbook : loadPlaybook(dataDir);
      const localAi = opts.localAi !== undefined ? opts.localAi : createLocalAiClient();
      const domain = classifyDomain(`${userRequest}\n${assistantDraft}`);

      const pred = await predictResponse({
        userRequest,
        assistantDraft,
        recentTurns: extracted.recentTurns,
        surface: "agy_cli",
        domain,
        db: store.db,
        playbook,
        localAi,
        backend: opts.backend || config.predictorBackend || "agy",
        agyModel: config.agyModel || "gemini-helium-high",
        ollamaModel: config.ollamaModel || "qwen2.5:3b",
        embedModel: config.embedModel || "nomic-embed-text",
        excludeSessionId: payload.conversationId || null,
        timeoutMs: Number(config.stopHookTimeoutMs) || 18000,
      });

      recordPrediction(store.db, {
        conversationId: payload.conversationId || "unknown",
        source: "stop_hook",
        domain: pred.domain,
        userRequest,
        assistantDraft,
        predictedReaction: pred.reaction,
        predictedPushback: pred.isPushback,
        needsRevision: pred.needsRevision,
        confidence: pred.confidence,
        predictedReply: pred.predictedUserReply,
        blindSpots: pred.blindSpots,
        suggestedFixes: pred.suggestedFixes,
      });

      const minConf = Number(config.minConfidence) || 0.78;
      if (
        config.mode === "active" &&
        pred.needsRevision &&
        pred.isPushback &&
        pred.confidence >= minConf
      ) {
        const pct = Math.round(pred.confidence * 100);
        const lines = [
          `[User Twin Pre-Flight Review — predicted ${pred.reaction} (${pct}% confidence)]`,
          `Likely user reaction: "${pred.predictedUserReply}"`,
        ];
        if (pred.blindSpots && pred.blindSpots.length) {
          lines.push("Blind spots to address before replying:");
          for (const b of pred.blindSpots) lines.push(`- ${b}`);
        }
        if (pred.suggestedFixes && pred.suggestedFixes.length) {
          lines.push("Suggested improvements:");
          for (const f of pred.suggestedFixes) lines.push(`- ${f}`);
        }
        lines.push("Revise or verify your response now to resolve these before finishing.");
        return {
          decision: "continue",
          reason: lines.join("\n"),
        };
      }

      return {};
    } finally {
      try {
        store.db.close();
      } catch {}
    }
  } catch {
    return {};
  }
}

module.exports = {
  shouldIgnoreHookPayload,
  extractLastTurnFromTranscript,
  handlePreInvocation,
  handleStop,
};
