"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createAgyCore,
  pcm16ToWavBuffer,
  computePcm16Stats,
  cleanWhisperTranscript,
} = require("../../agent/agy-core");

test("default work session persists across reloads and clears on delete", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-default-test-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  const homeDir = tmpRoot;
  fs.mkdirSync(path.join(homeDir, "Documents", "Code", "demo-proj", ".git"), { recursive: true });

  try {
    const core1 = createAgyCore({ clusterDir, homeDir, nodeId: "test-node", log: () => {} });
    assert.equal(core1.getDefaultSessionId(), null);

    const s1 = core1.createSession({ title: "Work Session One", workspace: "demo-proj" });
    const s2 = core1.createSession({ title: "Other Chat", workspace: "demo-proj" });

    const missing = core1.setDefaultSession("nonexistent-id");
    assert.equal(missing.ok, false);
    assert.equal(missing.notFound, true);

    const setRes = core1.setDefaultSession(s1.id);
    assert.equal(setRes.ok, true);
    assert.equal(setRes.defaultSessionId, s1.id);
    assert.equal(setRes.session.isDefault, true);

    const list1 = core1.listSessions();
    assert.equal(list1.find((x) => x.id === s1.id).isDefault, true);
    assert.equal(list1.find((x) => x.id === s2.id).isDefault, false);

    // Reload from disk
    const core2 = createAgyCore({ clusterDir, homeDir, nodeId: "test-node", log: () => {} });
    assert.equal(core2.getDefaultSessionId(), s1.id);
    assert.equal(core2.getDefaultSession().title, "Work Session One");
    assert.equal(core2.getInfo().defaultSessionId, s1.id);

    // Deleting the default session clears it cleanly
    assert.equal(core2.deleteSession(s1.id), true);
    assert.equal(core2.getDefaultSessionId(), null);

    const core3 = createAgyCore({ clusterDir, homeDir, nodeId: "test-node", log: () => {} });
    assert.equal(core3.getDefaultSessionId(), null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("startChatTurn with useDefaultSession routes into pinned default or auto-creates one", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-whisper-route-"));
  const clusterDir = path.join(tmpRoot, ".cluster");
  const binDir = path.join(tmpRoot, ".local", "bin");
  fs.mkdirSync(path.join(tmpRoot, "Documents", "Code", "pocket-cloud", ".git"), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const fakeAgy = path.join(binDir, "agy");
  fs.writeFileSync(
    fakeAgy,
    "#!/usr/bin/env node\nconsole.log(JSON.stringify({ type: 'result', text: 'ok' }));\n",
    { mode: 0o755 }
  );

  const prevBin = process.env.AGY_BIN;
  process.env.AGY_BIN = fakeAgy;
  try {
    const core = createAgyCore({ clusterDir, homeDir: tmpRoot, nodeId: "test-node", log: () => {} });
    // Auto-creates and pins default work session when none set
    const turn1 = core.startChatTurn({
      useDefaultSession: true,
      prompt: "Check cluster power draw",
      source: "atom-echo",
      via: "whisper",
    });
    const defId = core.getDefaultSessionId();
    assert.ok(defId);
    assert.equal(turn1.sessionId, defId);
    const sessAfter1 = core.getSession(defId);
    assert.equal(sessAfter1.messages[0].via, "whisper");

    // Subsequent turn routes into the same default session
    const turn2 = core.startChatTurn({
      useDefaultSession: true,
      prompt: "Follow up on power draw",
      source: "atom-echo",
      via: "whisper",
    });
    assert.equal(turn2.sessionId, defId);

    // Explicitly pinning another session redirects subsequent whisper turns
    const custom = core.createSession({ title: "Custom Work Chat" });
    core.setDefaultSession(custom.id);
    const turn3 = core.startChatTurn({
      useDefaultSession: true,
      prompt: "Route to custom chat",
      source: "atom-echo",
      via: "whisper",
    });
    assert.equal(turn3.sessionId, custom.id);
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    if (prevBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = prevBin;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("pcm16ToWavBuffer wraps raw PCM16 and passes existing WAV through, cleanWhisperTranscript strips noise tags", () => {
  const rawPcm = Buffer.alloc(320, 0x01);
  const wav = pcm16ToWavBuffer(rawPcm, 16000, 1, 16);
  assert.equal(wav.length, 44 + 320);
  assert.equal(wav.slice(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.slice(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), 320);

  // Passthrough when already WAV
  const wav2 = pcm16ToWavBuffer(wav);
  assert.equal(wav2, wav);

  assert.equal(cleanWhisperTranscript("  [BLANK_AUDIO]  Hello  cluster (silence) "), "Hello cluster");
  assert.equal(cleanWhisperTranscript("[BLANK_AUDIO]"), "");
  assert.equal(cleanWhisperTranscript("you", { rms: 120 }), "");
  assert.equal(cleanWhisperTranscript("you", { rms: 800 }), "you");

  const zeroStats = computePcm16Stats(wav);
  assert.equal(zeroStats.samples, 160);
  assert.equal(zeroStats.peak, 257);

  const silenceWav = pcm16ToWavBuffer(Buffer.alloc(32000, 0), 16000, 1, 16);
  const sStats = computePcm16Stats(silenceWav);
  assert.equal(sStats.rms, 0);
  assert.equal(sStats.peak, 0);
  assert.equal(sStats.durationSec, 1);

  const tone = Buffer.alloc(32000);
  for (let i = 0; i < 16000; i += 1) {
    tone.writeInt16LE(Math.round(5000 * Math.sin((2 * Math.PI * 440 * i) / 16000)), i * 2);
  }
  const toneStats = computePcm16Stats(tone);
  assert.ok(toneStats.rms > 3000);
  assert.ok(toneStats.peak >= 4990);
});
