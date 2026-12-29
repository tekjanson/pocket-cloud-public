"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

test("agent/index.js exposes POST /api/agy/transcribe accepting WAV and base64 audio", () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "agent", "index.js"), "utf8");
  assert.ok(src.includes('p === "/api/agy/transcribe" && req.method === "POST"'), "Missing /api/agy/transcribe POST route");
  assert.ok(src.includes('p === "/api/agy/whisper" || p === "/api/agy/transcribe"'), "Missing binary audio and proxy timeout handling for /api/agy/transcribe");
  assert.ok(src.includes("transcribeWithWhisper(wavBuf"), "Route must call transcribeWithWhisper");
  assert.ok(src.includes('toString("ascii") === "RIFF"'), "Route must detect existing RIFF/WAV headers");
});

test("agent/public/app.js implements dual-engine Whisper mic and redesigned composer without clobbering icons", () => {
  const appJs = fs.readFileSync(path.join(REPO_ROOT, "agent", "public", "app.js"), "utf8");

  for (const id of [
    "agyComposer",
    "agyComposerStatusWrap",
    "agyImageTrayWrap",
    "agyPromptInput",
    "agyImageFileInput",
    "agyAttachImgBtn",
    "agyBrowserBtn",
    "agyVoiceBtn",
    "agyQueueFromChatBtn",
    "agySessionMeta",
    "agyActionBtnWrap",
  ]) {
    assert.ok(appJs.includes(`id="${id}"`), `Missing composer element id="${id}"`);
  }

  for (const fn of [
    "function encodeAgyPcmWav16k(",
    "async function toggleAgyVoice(",
    "async function stopAgyVoice(",
    "function cancelAgyVoice(",
    "function startAgyVoice(",
    "function syncAgyComposerChrome(",
    "function renderAgyComposerStatusHtml(",
  ]) {
    assert.ok(appJs.includes(fn), `Missing function ${fn}`);
  }

  assert.ok(appJs.includes('"/api/agy/transcribe"'), "Mic engine must call /api/agy/transcribe");
  assert.ok(!appJs.includes('vBtn.textContent = agyUi.voiceActive ? "Listening" : "Mic"'), "updateAgyInPlace must not clobber #agyVoiceBtn SVG icon");

  const startIdx = appJs.indexOf("function renderAgyComposerHtml(ctx)");
  const endIdx = appJs.indexOf("function renderAgyPaneHtml(ctx)");
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const composerFn = appJs.slice(startIdx, endIdx);
  assert.ok(!composerFn.includes("style="), "Redesigned renderAgyComposerHtml must not use inline style= attributes");
});

test("agent/public/styles.css styles redesigned composer toolbar, voice bar, and mobile controls", () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, "agent", "public", "styles.css"), "utf8");
  for (const sel of [
    ".agy-tool-group",
    ".agy-action-group",
    ".agy-tool-btn",
    ".agy-tool-badge",
    ".agy-mic-btn",
    ".agy-mic-btn.is-recording",
    ".agy-voice-bar",
    ".agy-voice-bars",
    ".agy-voice-transcribing",
    ".agy-voice-error",
    ".agy-mode-banner",
    ".agy-send-btn.agy-stop-btn",
  ]) {
    assert.ok(css.includes(sel), `Missing CSS selector ${sel}`);
  }
});
