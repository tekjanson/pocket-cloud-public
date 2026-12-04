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
  assert.match(baseCss, /\.pc-card/);
  assert.match(baseCss, /\.pc-btn/);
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
  assert.equal(mod.esc("<a>&\"'"), "&lt;a&gt;&amp;&quot;&#39;");
});
