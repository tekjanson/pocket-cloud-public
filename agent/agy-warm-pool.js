"use strict";

const { loadShared } = require("./shared-loader");
const {
  agyDriver,
  createHarnessWarmPool,
  buildHarnessChildEnv,
} = loadShared("agent-harness");

function defaultResolveAgyBinary() {
  return agyDriver.resolveBinary();
}

function defaultBuildChildEnv() {
  return buildHarnessChildEnv({ harnessId: "agy" });
}

function createAgyWarmPool({
  resolveAgyBinary = null,
  buildChildEnv = null,
  resolveWorkspace = null,
  cwd = process.cwd(),
  idleTtlMs = 15 * 60 * 1000,
  enabled = true,
  spawnFn = null,
  harness = null,
  getDriver = null,
} = {}) {
  return createHarnessWarmPool({
    harness,
    getDriver,
    resolveBinary: resolveAgyBinary ? () => resolveAgyBinary() : null,
    buildChildEnv: buildChildEnv ? () => buildChildEnv() : null,
    resolveWorkspace,
    cwd,
    idleTtlMs,
    enabled,
    spawnFn,
  });
}

module.exports = {
  createAgyWarmPool,
  defaultResolveAgyBinary,
  defaultBuildChildEnv,
};
