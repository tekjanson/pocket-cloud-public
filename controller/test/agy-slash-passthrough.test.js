"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const { parseLeadingSlashCommand, buildEffectivePrompt } = require("../../agent/agy-core");
const { agyDriver } = require("../../shared/agent-harness");

function run() {
  // 1. parseLeadingSlashCommand detects slash commands cleanly
  assert.deepStrictEqual(parseLeadingSlashCommand("/browser open https://play.google.com/console"), {
    command: "browser",
    rest: "open https://play.google.com/console",
  });
  assert.deepStrictEqual(parseLeadingSlashCommand("/plan design thing"), { command: "plan", rest: "design thing" });
  assert.deepStrictEqual(parseLeadingSlashCommand("/goal finish migration"), { command: "goal", rest: "finish migration" });
  assert.deepStrictEqual(parseLeadingSlashCommand("/grill-me layout"), { command: "grill-me", rest: "layout" });
  assert.strictEqual(parseLeadingSlashCommand("Check the pocket-cloud cluster"), null);
  assert.strictEqual(parseLeadingSlashCommand("/etc/hosts is missing"), null);

  // 2. buildEffectivePrompt keeps leading /browser at index 0 even with cluster context, Waymark hint & images
  const t0 = 1_700_000_000_000;
  const slashRes = buildEffectivePrompt({
    cleanPrompt: "/browser open http://pocket-cloud.local:8080 and inspect Waymark",
    session: { workspace: "/workspace/Waymark" },
    getClusterContext: () => "HA VIP: http://pocket-cloud.local:8080",
    nowMs: t0,
    images: [{ path: "/tmp/shot.png", name: "shot.png" }],
  });
  assert.strictEqual(slashRes.slashCommand, "browser");
  assert.strictEqual(slashRes.injected, true);
  assert.strictEqual(slashRes.waymarkHintInjected, true);
  assert.strictEqual(slashRes.effectivePrompt.startsWith("/browser open http://pocket-cloud.local:8080"), true, "slash command MUST stay at index 0");
  assert.ok(slashRes.effectivePrompt.indexOf("[Background context") > 20, "cluster context must be appended after slash prompt");
  assert.ok(slashRes.effectivePrompt.includes("shot.png"), "image hint must still be included");

  // 3. Plain non-slash prompt preserves legacy prepend order
  const plainRes = buildEffectivePrompt({
    cleanPrompt: "Check pocket-cloud status",
    session: { workspace: "/workspace/pocket-cloud" },
    getClusterContext: () => "HA VIP: http://pocket-cloud.local:8080",
    nowMs: t0,
  });
  assert.strictEqual(plainRes.slashCommand, null);
  assert.strictEqual(plainRes.injected, true);
  assert.strictEqual(plainRes.effectivePrompt.startsWith("[Background context"), true);

  // 4. agyDriver.buildChatArgs enables slash commands explicitly when prompt begins with /
  const slashArgs = agyDriver.buildChatArgs({ prompt: "/browser open example.com", mode: "auto" });
  const settingsIdx = slashArgs.indexOf("--settings");
  assert.ok(settingsIdx >= 0, "expected --settings flag for leading slash command");
  assert.deepStrictEqual(JSON.parse(slashArgs[settingsIdx + 1]), { disableSlashCommands: false });
  assert.strictEqual(slashArgs.includes("--disable-slash-commands"), false);
  assert.strictEqual(slashArgs[slashArgs.length - 1], "-p=/browser open example.com");

  const normalArgs = agyDriver.buildChatArgs({ prompt: "hello", mode: "auto" });
  assert.strictEqual(normalArgs.includes("--settings"), false);

  // 5. Pocket Cloud UI wires #agyBrowserBtn, toggleAgyBrowserMode, and browser: payload
  const appJs = fs.readFileSync(path.join(__dirname, "../../agent/public/app.js"), "utf8");
  assert.ok(appJs.includes('id="agyBrowserBtn"'), "UI composer must render Browser button");
  assert.ok(appJs.includes("function toggleAgyBrowserMode()"), "UI must define toggleAgyBrowserMode");
  assert.ok(appJs.includes("browser: useBrowser || undefined"), "UI must send browser flag in /api/agy/chat");

  console.log("agy-slash-passthrough.test.js: all assertions passed");
}

run();
