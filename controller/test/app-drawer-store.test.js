"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  DEFAULT_GROUPS,
  inferDefaultGroupId,
  computeFrecencyScore,
  createAppDrawerStore,
} = require("../../agent/app-drawer-store");

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "app-drawer-store-"));
}

test("app-drawer-store initializes defaults and persists across reloads", () => {
  const dir = makeTmpDir();
  try {
    const store = createAppDrawerStore({ clusterDir: dir });
    const snap = store.getSnapshot();
    assert.equal(snap.version, 1);
    assert.equal(snap.layout.viewMode, "grouped");
    assert.equal(snap.layout.smartRowEnabled, true);
    assert.equal(snap.layout.smartRowLimit, 6);
    assert.deepEqual(snap.layout.groups.map((g) => g.id), DEFAULT_GROUPS.map((g) => g.id));

    const updated = store.updateLayout({ viewMode: "runtime", smartRowLimit: 8 });
    assert.equal(updated.layout.viewMode, "runtime");
    assert.equal(updated.layout.smartRowLimit, 8);

    const store2 = createAppDrawerStore({ clusterDir: dir });
    const reloaded = store2.getSnapshot();
    assert.equal(reloaded.layout.viewMode, "runtime");
    assert.equal(reloaded.layout.smartRowLimit, 8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("recordLaunch counts drawer clicks immediately, throttles proxy hits, and caps recentEvents at 60", () => {
  const dir = makeTmpDir();
  try {
    const store = createAppDrawerStore({ clusterDir: dir, proxyCooldownMs: 300000 });
    const baseMs = Date.UTC(2026, 11, 9, 14, 0, 0);

    for (let i = 0; i < 65; i += 1) {
      const res = store.recordLaunch("home-hub", { source: "drawer", nowMs: baseMs + i * 1000 });
      assert.equal(res.recorded, true);
    }

    const p1 = store.recordLaunch("waymark", { source: "proxy", nowMs: baseMs });
    assert.equal(p1.recorded, true);
    const p2 = store.recordLaunch("waymark", { source: "proxy", nowMs: baseMs + 60000 });
    assert.equal(p2.recorded, false);
    assert.equal(p2.throttled, true);
    const p3 = store.recordLaunch("waymark", { source: "proxy", nowMs: baseMs + 301000 });
    assert.equal(p3.recorded, true);

    const snap = store.getSnapshot(baseMs + 301000);
    assert.equal(snap.usage["home-hub"].clicks, 65);
    assert.equal(snap.usage["home-hub"].recentEvents.length, 60);
    assert.equal(snap.usage.waymark.proxyHits, 2);
    assert.equal(snap.usage.waymark.clicks, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("computeFrecencyScore rewards recency, frequency, and matching time-of-day", () => {
  const nowMs = Date.UTC(2026, 11, 9, 20, 0, 0);
  const nowHour = new Date(nowMs).getHours();
  const oppHour = (nowHour + 12) % 24;

  const recentBuckets = new Array(24).fill(0);
  recentBuckets[nowHour] = 10;
  const staleBuckets = new Array(24).fill(0);
  staleBuckets[oppHour] = 10;

  const recentScore = computeFrecencyScore(
    {
      clicks: 5,
      proxyHits: 0,
      recentEvents: [nowMs - 3600 * 1000, nowMs - 7200 * 1000],
      hourBuckets: recentBuckets,
    },
    nowMs
  );

  const oldScore = computeFrecencyScore(
    {
      clicks: 5,
      proxyHits: 0,
      recentEvents: [nowMs - 21 * 86400 * 1000, nowMs - 22 * 86400 * 1000],
      hourBuckets: staleBuckets,
    },
    nowMs
  );

  assert.ok(recentScore > oldScore, `expected recentScore (${recentScore}) > oldScore (${oldScore})`);
});

test("layout actions pin, hide, move apps, sanitize groups, and preserve usage on resetLayout", () => {
  const dir = makeTmpDir();
  try {
    const store = createAppDrawerStore({ clusterDir: dir });
    store.recordLaunch("pocket-call", { source: "drawer" });

    let snap = store.updateLayout({ action: "togglePin", appName: "Pocket-Call" });
    assert.deepEqual(snap.layout.pinnedApps, ["pocket-call"]);

    // Pinning an app removes it from hiddenApps; hiding removes from pinnedApps
    snap = store.updateLayout({ action: "toggleHidden", appName: "pocket-call" });
    assert.deepEqual(snap.layout.pinnedApps, []);
    assert.deepEqual(snap.layout.hiddenApps, ["pocket-call"]);

    snap = store.updateLayout({
      groups: [
        { id: "Bad ID!!", name: "Custom Media", collapsed: false },
        { id: "work-web", name: "Work", collapsed: true },
      ],
      appGroups: {
        "media-caster": "bad-id",
        waymark: "nonexistent-group",
      },
      smartRowLimit: 99,
    });
    assert.equal(snap.layout.smartRowLimit, 12);
    assert.equal(snap.layout.groups[0].id, "bad-id");
    assert.equal(snap.layout.appGroups["media-caster"], "bad-id");
    assert.equal(snap.layout.appGroups.waymark, undefined);

    // Deleting a custom group cleans orphaned appGroups
    snap = store.updateLayout({ groups: [{ id: "work-web", name: "Work", collapsed: false }] });
    assert.equal(snap.layout.appGroups["media-caster"], undefined);

    // resetLayout keeps usage intact; resetUsage clears usage while keeping layout
    snap = store.updateLayout({ action: "resetLayout" });
    assert.equal(snap.layout.groups.length, DEFAULT_GROUPS.length);
    assert.equal(snap.usage["pocket-call"].clicks, 1);

    snap = store.updateLayout({ action: "resetUsage" });
    assert.deepEqual(snap.usage, {});
    assert.equal(snap.layout.groups.length, DEFAULT_GROUPS.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mergeFromPeer performs LWW on layout and commutative idempotent merge on usage", () => {
  const dirA = makeTmpDir();
  const dirB = makeTmpDir();
  try {
    const storeA = createAppDrawerStore({ clusterDir: dirA });
    const storeB = createAppDrawerStore({ clusterDir: dirB });
    const t0 = Date.UTC(2026, 11, 9, 10, 0, 0);

    storeA.recordLaunch("home-hub", { source: "drawer", nowMs: t0 });
    storeA.recordLaunch("waymark", { source: "drawer", nowMs: t0 + 1000 });
    storeB.recordLaunch("home-hub", { source: "proxy", nowMs: t0 + 5000 });
    storeB.recordLaunch("media-caster", { source: "drawer", nowMs: t0 + 6000 });

    // Ensure storeB layout update is newer than storeA's initial layout
    const snapB = storeB.updateLayout({ action: "togglePin", appName: "media-caster" });

    const merge1 = storeA.mergeFromPeer(snapB);
    assert.equal(merge1.changed, true);
    assert.deepEqual(merge1.snapshot.layout.pinnedApps, ["media-caster"]);
    assert.equal(merge1.snapshot.usage["home-hub"].clicks, 1);
    assert.equal(merge1.snapshot.usage["home-hub"].proxyHits, 1);
    assert.equal(merge1.snapshot.usage.waymark.clicks, 1);
    assert.equal(merge1.snapshot.usage["media-caster"].clicks, 1);

    const merge2 = storeA.mergeFromPeer(snapB);
    assert.equal(merge2.changed, false);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test("inferDefaultGroupId classifies Pocket Cloud apps and Docker services into purpose groups", () => {
  assert.equal(inferDefaultGroupId({ name: "home-hub" }), "smart-home");
  assert.equal(inferDefaultGroupId({ name: "frigate", runtime: "docker" }), "smart-home");
  assert.equal(inferDefaultGroupId({ name: "media-caster" }), "media-casting");
  assert.equal(inferDefaultGroupId({ name: "sound-caster" }), "media-casting");
  assert.equal(inferDefaultGroupId({ name: "pocket-call" }), "ai-voice");
  assert.equal(inferDefaultGroupId({ name: "ollama", runtime: "docker" }), "ai-voice");
  assert.equal(inferDefaultGroupId({ name: "waymark" }), "work-web");
  assert.equal(inferDefaultGroupId({ name: "paper-caster" }), "displays-maker");
  assert.equal(inferDefaultGroupId({ name: "esp-flasher" }), "displays-maker");
  assert.equal(inferDefaultGroupId({ name: "mosquitto" }), "infrastructure");
  assert.equal(inferDefaultGroupId({ name: "custom-sys", system: true }), "infrastructure");
});
