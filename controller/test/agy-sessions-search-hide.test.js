"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createAgyCore } = require("../../agent/agy-core");

function makeTempEnv() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-search-hide-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  const wsDir = path.join(tmpRoot, "Documents", "Code", "demo-app");
  fs.mkdirSync(clusterDir, { recursive: true });
  fs.mkdirSync(path.join(wsDir, ".git"), { recursive: true });
  return { tmpRoot, clusterDir, wsDir };
}

function writeSessions(clusterDir, sessions) {
  fs.writeFileSync(path.join(clusterDir, "agy-sessions.json"), JSON.stringify(sessions), "utf8");
}

test("deleteSession soft-hides persisted sessions, preserves messages, clears default, and persists across reload", () => {
  const { tmpRoot, clusterDir, wsDir } = makeTempEnv();
  try {
    const core1 = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", enableOrphanReap: false, log: () => {} });
    const s1 = core1.createSession({ title: "Alpha Chat", workspace: wsDir });
    const s2 = core1.createSession({ title: "Beta Chat", workspace: wsDir });

    const s1Full = core1.getSession(s1.id);
    assert.ok(s1Full);
    core1.setDefaultSession(s1.id);
    assert.equal(core1.getDefaultSessionId(), s1.id);

    // Seed message + flagged state directly onto sessions file and reload
    const raw = JSON.parse(fs.readFileSync(path.join(clusterDir, "agy-sessions.json"), "utf8"));
    const target = raw.find((x) => x.id === s1.id);
    target.flagged = true;
    target.messages = [
      { id: "m1", role: "user", text: "Help with Zigbee pairing on the porch", createdAt: "2026-12-10T10:00:00.000Z" },
      { id: "m2", role: "assistant", text: "Sure, try holding the reset pin for 5 seconds.", status: "done", createdAt: "2026-12-10T10:00:05.000Z" },
    ];
    writeSessions(clusterDir, raw);

    const core2 = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", enableOrphanReap: false, log: () => {} });
    assert.equal(core2.getInfo().sessionsCount, 2);
    assert.equal(core2.getInfo().hiddenSessionsCount, 0);
    assert.equal(core2.getInfo().attentionSessions.some((s) => s.id === s1.id), true);

    assert.equal(core2.deleteSession(s1.id), true);
    assert.equal(core2.getDefaultSessionId(), null);
    assert.equal(core2.getHiddenSessionsCount(), 1);
    assert.equal(core2.listSessions().some((s) => s.id === s1.id), false);
    assert.equal(core2.listSessions().some((s) => s.id === s2.id), true);
    assert.equal(core2.getInfo().sessionsCount, 1);
    assert.equal(core2.getInfo().hiddenSessionsCount, 1);
    assert.equal(core2.getInfo().attentionSessions.some((s) => s.id === s1.id), false);

    // Still retrievable with includeHidden and retains all messages
    const hiddenSum = core2.listSessions({ includeHidden: true }).find((s) => s.id === s1.id);
    assert.ok(hiddenSum);
    assert.equal(hiddenSum.userHidden, true);
    assert.ok(hiddenSum.hiddenAt);
    assert.equal(hiddenSum.needsAttention, false);
    assert.equal(hiddenSum.flagged, false);
    assert.equal(hiddenSum.attentionLabel, "Hidden");
    assert.equal(core2.getSession(s1.id).messages.length, 2);

    // Reload from disk and verify persistence
    const core3 = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", enableOrphanReap: false, log: () => {} });
    assert.equal(core3.getHiddenSessionsCount(), 1);
    assert.equal(core3.listSessions().length, 1);
    assert.equal(core3.listSessions({ includeHidden: true }).find((s) => s.id === s1.id).userHidden, true);
    assert.equal(core3.getSession(s1.id).messages.length, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("ephemeral sessions and hard delete still remove sessions completely", () => {
  const { tmpRoot, clusterDir, wsDir } = makeTempEnv();
  try {
    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", enableOrphanReap: false, log: () => {} });
    const eph = core.createSession({ title: "Temp Ephemeral", workspace: wsDir, ephemeral: true });
    const perm = core.createSession({ title: "Hard Remove Me", workspace: wsDir });

    assert.equal(core.deleteSession(eph.id), true);
    assert.equal(core.getSession(eph.id), null);

    assert.equal(core.deleteSession(perm.id, { hard: true }), true);
    assert.equal(core.getSession(perm.id), null);
    assert.equal(core.getHiddenSessionsCount(), 0);
    assert.equal(core.deleteSession("nonexistent-id"), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("restoreSession unhides a session and returns it to active listSessions", () => {
  const { tmpRoot, clusterDir, wsDir } = makeTempEnv();
  try {
    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", enableOrphanReap: false, log: () => {} });
    const s1 = core.createSession({ title: "Recoverable Chat", workspace: wsDir });
    core.deleteSession(s1.id);
    assert.equal(core.listSessions().length, 0);
    assert.equal(core.getHiddenSessionsCount(), 1);

    assert.equal(core.restoreSession("does-not-exist").notFound, true);

    const out = core.restoreSession(s1.id);
    assert.equal(out.ok, true);
    assert.equal(out.session.userHidden, false);
    assert.equal(out.session.hiddenAt, null);
    assert.equal(core.getHiddenSessionsCount(), 0);
    assert.equal(core.listSessions().length, 1);

    const reloaded = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", enableOrphanReap: false, log: () => {} });
    assert.equal(reloaded.listSessions()[0].id, s1.id);
    assert.equal(reloaded.listSessions()[0].userHidden, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("listSessions query searches title, metadata, multi-word cross-field terms, and message body including hidden", () => {
  const { tmpRoot, clusterDir, wsDir } = makeTempEnv();
  try {
    const seeded = [
      {
        id: "s-title",
        title: "Christmas tree ESP32 lights",
        harness: "agy",
        workspace: wsDir,
        workspaceName: "demo-app",
        model: "gemini-pro-orchestrator-neon",
        mode: "auto",
        source: "pocket-cloud",
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-01T10:05:00.000Z",
        messages: [{ id: "m1", role: "user", text: "Ping the bulbs" }],
      },
      {
        id: "s-hidden-msg",
        title: "Old troubleshooting",
        harness: "agy",
        workspace: wsDir,
        workspaceName: "demo-app",
        model: "gemini-pro-orchestrator-neon",
        mode: "auto",
        source: "pocket-cloud",
        userHidden: true,
        hiddenAt: "2026-12-12T10:00:00.000Z",
        createdAt: "2026-11-15T10:00:00.000Z",
        updatedAt: "2026-11-15T10:15:00.000Z",
        messages: [
          { id: "m1", role: "user", text: "Why does the basement dehumidifier relay buzz?" },
          { id: "m2", role: "assistant", text: "The snubber capacitor across the coil prevents chatter when the solenoid switches off.", status: "done" },
        ],
      },
      {
        id: "s-meta",
        title: "Quick note",
        harness: "claude",
        workspace: path.join(tmpRoot, "Documents", "Code", "video-studio"),
        workspaceName: "video-studio",
        model: "claude-sonnet",
        mode: "auto",
        source: "pocket-cloud",
        createdAt: "2026-12-05T10:00:00.000Z",
        updatedAt: "2026-12-05T10:05:00.000Z",
        messages: [{ id: "m1", role: "assistant", text: "All rendered cleanly.", status: "done" }],
      },
    ];
    writeSessions(clusterDir, seeded);

    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", enableOrphanReap: false, log: () => {} });

    // Title match
    const titleHits = core.listSessions({ includeHidden: true, query: "esp32" });
    assert.equal(titleHits.length, 1);
    assert.equal(titleHits[0].id, "s-title");
    assert.equal(titleHits[0].matchSource, "title");

    // Metadata match (workspaceName + harness)
    const metaHits = core.listSessions({ includeHidden: true, query: "video-studio claude" });
    assert.equal(metaHits.length, 1);
    assert.equal(metaHits[0].id, "s-meta");
    assert.equal(metaHits[0].matchSource, "meta");

    // Deep message search finds hidden session with snippet
    const msgHits = core.listSessions({ includeHidden: true, query: "snubber capacitor" });
    assert.equal(msgHits.length, 1);
    assert.equal(msgHits[0].id, "s-hidden-msg");
    assert.equal(msgHits[0].userHidden, true);
    assert.equal(msgHits[0].matchSource, "message");
    assert.match(msgHits[0].matchSnippet, /snubber capacitor/i);

    // Excluding hidden hides the hidden match
    const visibleOnly = core.listSessions({ includeHidden: false, query: "snubber capacitor" });
    assert.equal(visibleOnly.length, 0);

    // Multi-word spanning title + message body
    const spanHits = core.listSessions({ includeHidden: true, query: "troubleshooting solenoid" });
    assert.equal(spanHits.length, 1);
    assert.equal(spanHits[0].id, "s-hidden-msg");
    assert.equal(spanHits[0].matchSource, "message");
    assert.match(spanHits[0].matchSnippet, /solenoid/i);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("saveSessions retains hidden sessions separately from MAX_SESSIONS active cap", () => {
  const { tmpRoot, clusterDir, wsDir } = makeTempEnv();
  try {
    const seeded = [];
    for (let i = 0; i < 55; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
      seeded.push({
        id: `active-${i}`,
        title: `Active ${i}`,
        harness: "agy",
        workspace: wsDir,
        workspaceName: "demo-app",
        model: "gemini-pro-orchestrator-neon",
        mode: "auto",
        source: "pocket-cloud",
        createdAt: ts,
        updatedAt: ts,
        messages: [],
      });
    }
    for (let i = 0; i < 12; i += 1) {
      const ts = new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString(); // older than active sessions
      seeded.push({
        id: `hidden-${i}`,
        title: `Hidden Old ${i}`,
        harness: "agy",
        workspace: wsDir,
        workspaceName: "demo-app",
        model: "gemini-pro-orchestrator-neon",
        mode: "auto",
        source: "pocket-cloud",
        userHidden: true,
        hiddenAt: ts,
        createdAt: ts,
        updatedAt: ts,
        messages: [{ id: "m1", role: "user", text: `archive token-${String(i).padStart(2, "0")}` }],
      });
    }
    writeSessions(clusterDir, seeded);

    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", enableOrphanReap: false, log: () => {} });
    // Trigger saveSessions via creating one more session
    core.createSession({ title: "Newest Active", workspace: wsDir });

    assert.equal(core.listSessions().length, 50);
    assert.equal(core.getHiddenSessionsCount(), 12);
    const oldHit = core.listSessions({ includeHidden: true, query: "archive token-00" });
    assert.equal(oldHit.length, 1);
    assert.equal(oldHit[0].id, "hidden-0");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
