"use strict";

const {
  isRemoteAgyShim,
  resolveExecutable,
  buildHarnessChildEnv,
  probeBinaryVersion,
  parseJsonLoose,
  summarizeToolParams,
  extractStepProgressFromTool,
} = require("./binary");
const { agyDriver, DEFAULT_MODELS: AGY_DEFAULT_MODELS, parseUsageOutput, recoverTranscript: recoverAgyTranscript } = require("./drivers/agy");
const { claudeDriver, DEFAULT_MODELS: CLAUDE_DEFAULT_MODELS } = require("./drivers/claude");
const { codexDriver, DEFAULT_MODELS: CODEX_DEFAULT_MODELS } = require("./drivers/codex");
const { createHarnessRegistry, defaultRegistry } = require("./registry");
const { createHarnessWarmPool } = require("./warm-worker");
const modelTiers = require("./model-tiers");
const rollingUpdate = require("./rolling-update");
const usageBreakdown = require("./usage-breakdown");

module.exports = {
  createHarnessRegistry,
  defaultRegistry,
  registerHarness: (driver) => defaultRegistry.register(driver),
  getHarness: (id) => defaultRegistry.get(id),
  resolveActiveHarnessId: (id, opts) => defaultRegistry.resolveActiveId(id, opts),
  resolveDriver: (id, opts) => defaultRegistry.resolveDriver(id, opts),
  detectHarnesses: (opts) => defaultRegistry.detectHarnesses(opts),
  createHarnessWarmPool,
  isRemoteAgyShim,
  resolveExecutable,
  buildHarnessChildEnv,
  probeBinaryVersion,
  parseJsonLoose,
  summarizeToolParams,
  extractStepProgressFromTool,
  agyDriver,
  claudeDriver,
  codexDriver,
  AGY_DEFAULT_MODELS,
  CLAUDE_DEFAULT_MODELS,
  CODEX_DEFAULT_MODELS,
  parseUsageOutput,
  recoverAgyTranscript,
  ...modelTiers,
  ...rollingUpdate,
  ...usageBreakdown,
};
