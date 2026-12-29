"use strict";

const assert = require("assert");
const test = require("node:test");
const {
  MODEL_CATALOG,
  getModelPreset,
  computePoolBudget,
  alignTensorSplit,
  parseFlags,
} = require("../lib/llm-pool");

const SAMPLE_FLEET = [
  {
    status: {
      nodeId: "gpu-host-1",
      status: "online",
      platform: "linux",
      roles: ["gpu", "worker"],
      lanIp: "192.0.2.187",
      mem: { totalMB: 31980, availableMB: 19000 },
    },
  },
  {
    status: {
      nodeId: "workstation-1",
      status: "online",
      platform: "linux",
      lanIp: "192.0.2.37",
      mem: { totalMB: 14899, availableMB: 7800 },
    },
  },
  {
    status: {
      nodeId: "game-host-1",
      status: "online",
      platform: "linux",
      roles: ["gaming"],
      lanIp: "192.0.2.78",
      mem: { totalMB: 3988, availableMB: 2260 },
    },
  },
  {
    status: {
      nodeId: "node-jelly",
      status: "online",
      platform: "android",
      lanIp: "192.0.2.248",
      mem: { totalMB: 7734, availableMB: 5520 },
    },
  },
  {
    status: {
      nodeId: "node-poco",
      status: "online",
      platform: "android",
      lanIp: "192.0.2.48",
      mem: { totalMB: 7205, availableMB: 3400 },
    },
  },
  {
    status: {
      nodeId: "node-pixel",
      status: "online",
      platform: "android",
      lanIp: "192.0.2.47",
      mem: { totalMB: 5594, availableMB: 2340 },
    },
  },
  {
    status: {
      nodeId: "node-note",
      status: "online",
      platform: "android",
      lanIp: "192.0.2.247",
      mem: { totalMB: 5576, availableMB: 960 },
    },
  },
  {
    status: {
      nodeId: "media-box-1",
      status: "online",
      platform: "linux",
      lanIp: "192.0.2.35",
      mem: { totalMB: 745, availableMB: 417 },
    },
  },
  {
    status: {
      nodeId: "mac-host-1",
      status: "online",
      platform: "macos",
      lanIp: "192.0.2.52",
      mem: { totalMB: 4096, availableMB: 1511 },
    },
  },
  {
    status: {
      nodeId: "node-oneplus",
      status: "offline",
      platform: "android",
      lanIp: "192.0.2.250",
      mem: { totalMB: 8192, availableMB: 0 },
    },
  },
];

test("MODEL_CATALOG contains Android and Hybrid presets", () => {
  assert.ok(MODEL_CATALOG.length >= 4);
  assert.strictEqual(getModelPreset("gemma-3-12b-q4").sizeMB, 7301);
  assert.strictEqual(getModelPreset("qwen3-30b-a3b-q4").sizeMB, 18557);
  assert.strictEqual(getModelPreset("nonexistent"), null);
});

test("computePoolBudget hybrid excludes Pi3b/MacBook/offline and reserves headroom", () => {
  const b = computePoolBudget(SAMPLE_FLEET, {
    profile: "hybrid",
    gpuFreeVramMB: 6500,
    excludeIds: ["media-box-1", "mac-host-1"],
  });
  assert.strictEqual(b.coordinator, "gpu-host-1");
  const ids = b.devices.map((d) => `${d.id}:${d.kind}`);
  assert.ok(ids.includes("gpu-host-1:cuda"));
  assert.ok(ids.includes("gpu-host-1:linux-cpu"));
  assert.ok(ids.includes("workstation-1:linux-cpu"));
  assert.ok(ids.includes("game-host-1:linux-cpu"));
  assert.ok(ids.includes("node-jelly:android-cpu"));
  assert.ok(ids.includes("node-poco:android-cpu"));
  assert.ok(ids.includes("node-pixel:android-cpu"));
  // note9 has only 960MB avail - 950 reserve = 10MB (<450 min) -> skipped safely
  assert.ok(!ids.includes("node-note:android-cpu"));
  assert.ok(!b.devices.some((d) => d.id === "media-box-1"));
  assert.ok(!b.devices.some((d) => d.id === "mac-host-1"));
  assert.ok(!b.devices.some((d) => d.id === "node-oneplus"));

  const behGpu = b.devices.find((d) => d.id === "gpu-host-1" && d.kind === "cuda");
  assert.strictEqual(behGpu.usableMB, 5988);
  // llama.cpp v1.2.0 orders RPC servers FIRST, local CUDA0 LAST.
  assert.strictEqual(b.devices[b.devices.length - 1].kind, "cuda");
  assert.ok(b.tensorSplitArg.endsWith(",5988"));
  assert.ok(b.totalUsableMB > 35000);
});

test("computePoolBudget android-only filters strictly to Android nodes", () => {
  const b = computePoolBudget(SAMPLE_FLEET, {
    profile: "android-only",
    gpuFreeVramMB: 6500,
  });
  assert.strictEqual(b.coordinator, "node-jelly");
  assert.ok(b.devices.every((d) => d.android));
  assert.strictEqual(b.devices.length, 3);
  assert.strictEqual(b.totalUsableMB, (5520 - 950) + (3400 - 950) + (2340 - 950));
});

test("computePoolBudget respects rpcReachableMap", () => {
  const b = computePoolBudget(SAMPLE_FLEET, {
    profile: "android-only",
    rpcReachableMap: {
      "node-jelly": true,
      "node-poco": false,
      "node-pixel": true,
      "node-note": false,
    },
  });
  assert.deepStrictEqual(
    b.devices.map((d) => d.id),
    ["node-jelly", "node-pixel"]
  );
  assert.ok(b.skipped.some((s) => s.id === "node-poco" && s.reason === "rpc-unreachable"));
});

test("alignTensorSplit matches llama-server --list-devices ordering", () => {
  const budget = computePoolBudget(SAMPLE_FLEET, {
    profile: "hybrid",
    gpuFreeVramMB: 6500,
  });
  const listOut = [
    "Available devices:",
    "  RPC[192.0.2.37:50052]: CPU (14899 MiB, 7800 MiB free)",
    "  RPC[192.0.2.248:50052]: CPU (7734 MiB, 5520 MiB free)",
    "  CUDA0: NVIDIA GeForce GTX 1070 (8192 MiB, 6500 MiB free)",
  ].join("\n");
  const aligned = alignTensorSplit(listOut, budget.devices);
  assert.strictEqual(aligned.rawCount, 3);
  assert.strictEqual(aligned.devices.length, 3);
  assert.deepStrictEqual(
    aligned.devices.map((d) => d.nodeId),
    ["workstation-1", "node-jelly", "gpu-host-1"]
  );
  assert.strictEqual(aligned.tensorSplitArg, "5752,4570,5988");
});

test("computePoolBudget skips gpu-host-1 CUDA when VRAM is busy or noGpu is set", () => {
  const busy = computePoolBudget(SAMPLE_FLEET, {
    profile: "hybrid",
    gpuFreeVramMB: 1800,
  });
  assert.ok(!busy.devices.some((d) => d.kind === "cuda"));
  assert.ok(busy.devices.some((d) => d.id === "gpu-host-1" && d.kind === "linux-cpu"));

  const disabled = computePoolBudget(SAMPLE_FLEET, {
    profile: "hybrid",
    gpuFreeVramMB: 6500,
    noGpu: true,
  });
  assert.ok(!disabled.devices.some((d) => d.kind === "cuda"));
});

test("computePoolBudget gpu-moe keeps only gpu-host-1 CUDA + local CPU offload", () => {
  const b = computePoolBudget(SAMPLE_FLEET, {
    profile: "gpu-moe",
    gpuFreeVramMB: 6300,
  });
  assert.strictEqual(b.coordinator, "gpu-host-1");
  assert.strictEqual(b.rpcArg, "");
  assert.deepStrictEqual(
    b.devices.map((d) => `${d.id}:${d.kind}`).sort(),
    ["gpu-host-1:cuda", "gpu-host-1:linux-cpu-local"]
  );
  assert.ok(b.totalUsableMB > 20000);
});

test("parseFlags handles booleans, key-value, and = syntax", () => {
  const { positionals, flags } = parseFlags([
    "start",
    "qwen3-30b-a3b-q4",
    "--profile",
    "hybrid",
    "--ctx=8192",
    "--force",
  ]);
  assert.deepStrictEqual(positionals, ["start", "qwen3-30b-a3b-q4"]);
  assert.deepStrictEqual(flags, { profile: "hybrid", ctx: "8192", force: true });
});
