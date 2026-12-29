"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_MODEL_TIERS = Object.freeze({
  chat: "gemini-pro-orchestrator-neon",
  heavy: "gemini-pro-orchestrator-neon",
  max: "gemini-4-neon-xhigh",
  judge: "gemini-4-neon-high",
  fast: "gemini-helium-low",
  balanced: "gemini-helium-medium",
  json: "gemini-helium-high",
  economyChat: "gemini-helium-high",
  economyFast: "gemini-helium-low",
  economyClaudeChat: "claude-sonnet-5-5-medium",
  economyClaudeFast: "claude-sonnet-5-5-low",
  orchestratorPlanner: "gemini-4-neon-high",
  orchestratorExecutor: "gemini-helium-high",
  adoptedModelRelease: "gemini-helium",
});

const LEGACY_FAST_MODELS = Object.freeze([
  "pocket-cloud-fast",
  "gemini-4-neon-low",
  "gemini-3.8-flash",
  "gemini-4-hydrogen-low",
]);

const LEGACY_JSON_MODELS = Object.freeze([
  "claude-sonnet-5-5-low",
]);

function readTierOverrides(clusterDir) {
  const baseDir = clusterDir || path.join(os.homedir(), ".cluster");
  const filePath = path.join(baseDir, "agy-model-tiers.json");
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean = {};
    for (const key of Object.keys(DEFAULT_MODEL_TIERS)) {
      if (typeof parsed[key] === "string" && parsed[key].trim()) {
        clean[key] = parsed[key].trim();
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function getModelTiers({ clusterDir } = {}) {
  const overrides = readTierOverrides(clusterDir);
  return { ...DEFAULT_MODEL_TIERS, ...overrides };
}

function resolveModelTier(tierName, opts = {}) {
  const tiers = getModelTiers(opts);
  const key = String(tierName || "").trim();
  return tiers[key] || DEFAULT_MODEL_TIERS.chat;
}

function isLegacyFastModel(id) {
  const val = String(id || "").trim();
  if (!val) return true;
  if (LEGACY_FAST_MODELS.includes(val)) return true;
  if (/^gemini-3\.8-flash/i.test(val)) return true;
  return false;
}

function isHeavyGeminiModel(id) {
  return /^gemini-(?:pro-orchestrator|4-neon|4-carbon-(?:high|medium))/i.test(String(id || "").trim());
}

function isFastGeminiModel(id) {
  return /^gemini-(?:helium|4-hydrogen)/i.test(String(id || "").trim());
}

module.exports = {
  DEFAULT_MODEL_TIERS,
  LEGACY_FAST_MODELS,
  LEGACY_JSON_MODELS,
  getModelTiers,
  resolveModelTier,
  isLegacyFastModel,
  isHeavyGeminiModel,
  isFastGeminiModel,
};
