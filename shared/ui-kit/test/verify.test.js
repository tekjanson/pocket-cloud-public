"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const vm = require("vm");

const UI_KIT_DIR = path.resolve(__dirname, "..");

test("tokens.css and base.css expose canonical --pc-* tokens and light theme support", () => {
  const tokensCss = fs.readFileSync(path.join(UI_KIT_DIR, "tokens.css"), "utf8");
  const baseCss = fs.readFileSync(path.join(UI_KIT_DIR, "base.css"), "utf8");
  assert.match(tokensCss, /--pc-bg:\s*#050811/);
  assert.match(tokensCss, /--pc-surface:/);
  assert.match(tokensCss, /\[data-theme="light"\]/);
  assert.match(tokensCss, /--pc-dur-base:\s*240ms/);
  assert.match(tokensCss, /--pc-ease-enter:/);
  assert.match(tokensCss, /--pc-ease-spring:/);
  assert.match(tokensCss, /--pc-motion-scale:\s*1/);
  assert.match(tokensCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(tokensCss, /\[data-motion="reduced"\]/);
  assert.match(baseCss, /\.pc-card/);
  assert.match(baseCss, /\.pc-btn/);
});

test("motion.css defines Disney animation keyframes and reduced-motion collapse", () => {
  const motionCss = fs.readFileSync(path.join(UI_KIT_DIR, "motion.css"), "utf8");
  for (const kf of ["pcStageEnter", "pcStampIn", "pcShakeError", "pcPulseHold", "pcHitFlash", "pcToastIn"]) {
    assert.match(motionCss, new RegExp(`@keyframes\\s+${kf}\\b`), `Missing @keyframes ${kf}`);
  }
  assert.match(motionCss, /\.pc-glider/);
  assert.match(motionCss, /\.pc-arc-ghost/);
  assert.match(motionCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(motionCss, /\[data-motion="reduced"\]/);
});

test("dom.js attaches PocketUI and esc() safely in browser script mode", () => {
  const src = fs.readFileSync(path.join(UI_KIT_DIR, "dom.js"), "utf8");
  const sandbox = {
    window: { isSecureContext: false },
    document: {
      createElement(tag) {
        const attrs = {};
        const children = [];
        return {
          tagName: tag.toUpperCase(),
          attrs,
          children,
          dataset: {},
          style: {},
          setAttribute(k, v) { attrs[k] = String(v); },
          addEventListener() {},
          appendChild(c) { children.push(c); },
        };
      },
      createTextNode(txt) {
        return { nodeType: 3, textContent: txt };
      },
    },
    setTimeout,
  };
  sandbox.globalThis = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: "shared/ui-kit/dom.js" });

  assert.equal(typeof sandbox.window.PocketUI, "object");
  assert.equal(typeof sandbox.window.esc, "function");
  assert.equal(
    sandbox.window.esc(`<img src="x" onerror='alert(1)'> &`),
    "&lt;img src=&quot;x&quot; onerror=&#39;alert(1)&#39;&gt; &amp;"
  );

  const btn = sandbox.window.PocketUI.el("button", { className: "pc-btn", disabled: true }, ["Save"]);
  assert.equal(btn.tagName, "BUTTON");
  assert.equal(btn.className, "pc-btn");
  assert.equal(btn.attrs.disabled, "");
  assert.equal(btn.children[0].textContent, "Save");
});

test("dom.mjs exports the same helper surface as dom.js", async () => {
  const mod = await import(pathToFileURL(path.join(UI_KIT_DIR, "dom.mjs")).href);
  for (const fn of ["esc", "el", "copyTextToClipboard", "showToast", "connectSSE", "apiJson"]) {
    assert.equal(typeof mod[fn], "function", `Expected export ${fn}`);
  }
  assert.equal(typeof mod.motion, "object");
  const motionKeys = [
    "prefersReducedMotion",
    "setMotionPreference",
    "initMotionPreference",
    "stagger",
    "flip",
    "glideIndicator",
    "arcFly",
    "countTo",
    "drawSvg",
    "pulse",
  ];
  for (const mk of motionKeys) {
    assert.equal(typeof mod.motion[mk], "function", `Expected mod.motion.${mk}`);
  }
  assert.ok(Object.keys(mod).length <= 12, `Expected <= 12 ESM exports, got ${Object.keys(mod).length}`);
  assert.equal(mod.esc("<a>&\"'"), "&lt;a&gt;&amp;&quot;&#39;");
});

test("dom.js exposes PocketUI.motion parity with dom.mjs", () => {
  const src = fs.readFileSync(path.join(UI_KIT_DIR, "dom.js"), "utf8");
  const sandbox = {
    window: { isSecureContext: false },
    document: {
      documentElement: { dataset: {} },
      createElement() { return { setAttribute() {}, addEventListener() {}, appendChild() {}, style: {}, dataset: {} }; },
      createTextNode(t) { return { textContent: t }; },
    },
    setTimeout,
  };
  sandbox.globalThis = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: "shared/ui-kit/dom.js" });
  const m = sandbox.window.PocketUI.motion;
  assert.equal(typeof m, "object");
  for (const mk of [
    "prefersReducedMotion",
    "setMotionPreference",
    "initMotionPreference",
    "stagger",
    "flip",
    "glideIndicator",
    "arcFly",
    "countTo",
    "drawSvg",
    "pulse",
  ]) {
    assert.equal(typeof m[mk], "function", `Expected PocketUI.motion.${mk}`);
  }
  assert.equal(m.setMotionPreference("reduced"), "reduced");
  assert.equal(m.prefersReducedMotion(), true);
  assert.equal(m.setMotionPreference("full"), "full");
  assert.equal(m.prefersReducedMotion(), false);
});
