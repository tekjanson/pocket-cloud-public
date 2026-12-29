"use strict";

const os = require("os");
const { agyDriver } = require("./drivers/agy");
const { claudeDriver } = require("./drivers/claude");
const { codexDriver } = require("./drivers/codex");

const REQUIRED_DRIVER_METHODS = [
  "resolveBinary",
  "buildChatArgs",
  "createStreamParser",
];

function validateDriver(driver) {
  if (!driver || typeof driver !== "object") {
    throw new Error("Harness driver must be an object");
  }
  const id = String(driver.id || "").trim().toLowerCase();
  if (!id || !/^[a-z0-9_-]{1,32}$/.test(id) || id === "auto") {
    throw new Error(`Invalid harness driver id '${driver.id}'`);
  }
  if (!driver.label || typeof driver.label !== "string") {
    throw new Error(`Harness driver '${id}' missing label`);
  }
  for (const method of REQUIRED_DRIVER_METHODS) {
    if (typeof driver[method] !== "function") {
      throw new Error(`Harness driver '${id}' missing required method '${method}'`);
    }
  }
  return id;
}

function createHarnessRegistry({
  drivers = [agyDriver, claudeDriver, codexDriver],
  defaultHarness = "agy",
} = {}) {
  const driverMap = new Map();

  function register(driver) {
    const id = validateDriver(driver);
    driverMap.set(id, { ...driver, id });
    return driverMap.get(id);
  }

  for (const d of drivers) {
    register(d);
  }

  function get(id) {
    const clean = String(id || "").trim().toLowerCase();
    if (!clean) return null;
    return driverMap.get(clean) || null;
  }

  function listIds() {
    return Array.from(driverMap.keys());
  }

  function listDrivers() {
    return Array.from(driverMap.values());
  }

  function resolveActiveId(requestedId = null, { homeDir = os.homedir(), env = process.env } = {}) {
    const raw = String(requestedId || (env && env.POCKET_CLOUD_HARNESS) || defaultHarness || "agy")
      .trim()
      .toLowerCase();

    if (raw === "auto") {
      for (const driver of driverMap.values()) {
        try {
          if (driver.resolveBinary({ homeDir, env })) {
            return driver.id;
          }
        } catch {}
      }
      return driverMap.has(defaultHarness) ? defaultHarness : (listIds()[0] || "agy");
    }

    if (driverMap.has(raw)) {
      return raw;
    }
    return driverMap.has(defaultHarness) ? defaultHarness : (listIds()[0] || "agy");
  }

  function resolveDriver(requestedId = null, { homeDir = os.homedir(), env = process.env } = {}) {
    const activeId = resolveActiveId(requestedId, { homeDir, env });
    return driverMap.get(activeId) || agyDriver;
  }

  function detectHarnesses({ homeDir = os.homedir(), env = process.env, activeId = null } = {}) {
    const effectiveActive = activeId
      ? resolveActiveId(activeId, { homeDir, env })
      : resolveActiveId(null, { homeDir, env });

    const out = [];
    for (const driver of driverMap.values()) {
      let resolved = null;
      let version = null;
      try {
        resolved = driver.resolveBinary({ homeDir, env });
        if (resolved && typeof driver.getVersion === "function") {
          version = driver.getVersion({ homeDir, env, resolved });
        }
      } catch {}
      out.push({
        id: driver.id,
        label: driver.label,
        installed: Boolean(resolved),
        active: driver.id === effectiveActive,
        binary: resolved ? resolved.bin : null,
        version: version || null,
        defaultModel: driver.defaultModel || null,
        capabilities: { ...(driver.capabilities || {}) },
      });
    }
    return out;
  }

  return {
    register,
    get,
    listIds,
    listDrivers,
    resolveActiveId,
    resolveDriver,
    detectHarnesses,
  };
}

const defaultRegistry = createHarnessRegistry();

module.exports = {
  createHarnessRegistry,
  defaultRegistry,
};
