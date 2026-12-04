"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  detectSingletonServices,
  computeSafeNodeConcurrency,
  classifySpecs,
  createWorkQueue,
  renderAndroidPlaywrightConfig,
} = require("../lib/e2e-runner");

function run() {
  // 1. detectSingletonServices
  const singletons = detectSingletonServices({
    services: [
      { name: "cluster-agent", state: "run" },
      { name: "node-red", state: "run" },
      { name: "mosquitto", state: "down" },
      { name: "zigbee2mqtt", state: "run" },
    ],
  });
  assert.deepStrictEqual(singletons, ["node-red", "zigbee2mqtt"]);
  assert.deepStrictEqual(detectSingletonServices(null), []);

  // 2. computeSafeNodeConcurrency
  const offline = computeSafeNodeConcurrency({ online: false });
  assert.strictEqual(offline.eligible, false);
  assert.strictEqual(offline.skipReason, "offline");

  const hotPhone = computeSafeNodeConcurrency({
    online: true,
    status: {
      mem: { availableMB: 3500 },
      battery: { temperature: 43.5 },
      services: [],
    },
  });
  assert.strictEqual(hotPhone.eligible, false);
  assert(hotPhone.skipReason.startsWith("thermal"));

  const singletonLowRam = computeSafeNodeConcurrency({
    online: true,
    status: {
      mem: { availableMB: 1100 },
      battery: { temperature: 32 },
      services: [{ name: "mosquitto", state: "run" }],
    },
  });
  assert.strictEqual(singletonLowRam.eligible, false);
  assert(singletonLowRam.skipReason.startsWith("low_ram"));

  const singletonMidRam = computeSafeNodeConcurrency({
    online: true,
    status: {
      mem: { availableMB: 2100 },
      battery: { temperature: 33 },
      services: [{ name: "zigbee2mqtt", state: "run" }],
    },
  });
  assert.strictEqual(singletonMidRam.eligible, true);
  assert.strictEqual(singletonMidRam.workers, 1);

  const singletonHighRam = computeSafeNodeConcurrency({
    online: true,
    status: {
      mem: { availableMB: 2600 },
      battery: { temperature: 33 },
      services: [{ name: "node-red", state: "run" }],
    },
  });
  assert.strictEqual(singletonHighRam.eligible, true);
  assert.strictEqual(singletonHighRam.workers, 2);

  const nonSingletonHighRam = computeSafeNodeConcurrency({
    online: true,
    status: {
      mem: { availableMB: 4000 },
      battery: { temperature: 31 },
      services: [],
    },
  });
  assert.strictEqual(nonSingletonHighRam.eligible, true);
  assert.strictEqual(nonSingletonHighRam.workers, 2);

  // 3. classifySpecs + createWorkQueue
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pc-e2e-test-"));
  try {
    const e2eDir = path.join(tmpRepo, "tests", "e2e");
    fs.mkdirSync(e2eDir, { recursive: true });
    fs.writeFileSync(path.join(e2eDir, "design-audit.spec.js"), "test('skip me', () => {});\n");
    fs.writeFileSync(path.join(e2eDir, "small.spec.js"), "test('a', () => {});\n");
    fs.writeFileSync(path.join(e2eDir, "medium.spec.js"), "test('a', () => {});\ntest('b', () => {});\ntest('c', () => {});\n");
    fs.writeFileSync(path.join(e2eDir, "large.spec.js"), "test('a', () => {});\ntest('b', () => {});\ntest('c', () => {});\ntest('d', () => {});\ntest('e', () => {});\n");
    fs.writeFileSync(
      path.join(e2eDir, "pinned.spec.js"),
      "test('p', async ({ page }) => { await page.goto('http://localhost:3000/'); });\n"
    );

    const classified = classifySpecs(tmpRepo, null, { "tests/e2e/small.spec.js": 50 });
    assert.strictEqual(classified.length, 4);
    assert.strictEqual(classified[0].path, "tests/e2e/small.spec.js");
    assert.strictEqual(classified[1].path, "tests/e2e/large.spec.js");
    const pinned = classified.find((s) => s.path === "tests/e2e/pinned.spec.js");
    assert.strictEqual(pinned.requiresPort3000, true);

    fs.writeFileSync(path.join(e2eDir, "unit-helper.spec.js"), "test('u', () => {});\n");
    assert.strictEqual(classifySpecs(tmpRepo, null, {}, { e2eOnly: false }).length, 5);
    const e2eOnly = classifySpecs(tmpRepo, null, {}, { e2eOnly: true });
    assert.strictEqual(e2eOnly.length, 4);
    assert(e2eOnly.every((s) => !path.basename(s.path).startsWith("unit-")));

    const queue = createWorkQueue(classified, { hasPort3000Node: true });
    assert.strictEqual(queue.remainingCount(), 4);
    assert.strictEqual(queue.getSkippedSpecs().length, 0);

    // Phone cannot pull port-3000 spec
    const phoneBatch = queue.pullBatch({ canServePort3000: false, batchSize: 2, activeWorkers: 1 });
    assert(phoneBatch.every((s) => !s.requiresPort3000));

    // Local workstation pulls port-3000 spec first
    const localBatch = queue.pullBatch({ canServePort3000: true, batchSize: 4, activeWorkers: 1 });
    assert.strictEqual(localBatch.length, 1);
    assert.strictEqual(localBatch[0].path, "tests/e2e/pinned.spec.js");

    // Adaptive tail batching: with <= 4 general specs left, batchSize=4 collapses to 1
    const qTail = createWorkQueue(classified.filter((s) => !s.requiresPort3000), { hasPort3000Node: true });
    const tailPull = qTail.pullBatch({ canServePort3000: false, batchSize: 4, activeWorkers: 2 });
    assert.strictEqual(tailPull.length, 1);
    const lightPull = qTail.pullBatch({ canServePort3000: false, batchSize: 4, activeWorkers: 2, preferLightest: true });
    assert.strictEqual(lightPull[0].path, "tests/e2e/medium.spec.js");

    // Requeue allows 1 retry (maxAttempts=2), then marks exhausted
    const rq1 = qTail.requeue(tailPull);
    assert.strictEqual(rq1.requeued.length, 1);
    assert.strictEqual(rq1.exhausted.length, 0);
    const repulled = qTail.pullBatch({ canServePort3000: false, batchSize: 1, activeWorkers: 2 });
    const rq2 = qTail.requeue(repulled);
    assert.strictEqual(rq2.requeued.length, 0);
    assert.strictEqual(rq2.exhausted.length, 1);

    // Skips port-3000 specs when no port-3000 node exists
    const qNo3000 = createWorkQueue(classified, { hasPort3000Node: false });
    assert.strictEqual(qNo3000.getSkippedSpecs().length, 1);
    assert.strictEqual(qNo3000.remainingCount(), 3);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }

  // 4. renderAndroidPlaywrightConfig
  const cfg = renderAndroidPlaywrightConfig({ port: 3099, executablePath: "/usr/bin/chromium-browser" });
  assert(cfg.includes('channel: undefined'));
  assert(cfg.includes('--no-sandbox'));
  assert(cfg.includes('3099'));
  assert(cfg.includes('/usr/bin/chromium-browser'));

  console.log("e2e-runner.test.js: all assertions passed");
}

run();
