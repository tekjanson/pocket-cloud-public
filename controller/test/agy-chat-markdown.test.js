"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const AGENT_INDEX_HTML = path.resolve(__dirname, "../../agent/public/index.html");
const AGENT_APP_JS = path.resolve(__dirname, "../../agent/public/app.js");
const appJs = fs.readFileSync(AGENT_APP_JS, "utf8");
const indexHtml = fs.readFileSync(AGENT_INDEX_HTML, "utf8");

function loadChatMarkdownHelpers() {
  const sliceBetween = (startMarker, endMarker) => {
    const start = appJs.indexOf(startMarker);
    assert.ok(start >= 0, `Missing marker: ${startMarker}`);
    const end = appJs.indexOf(endMarker, start);
    assert.ok(end > start, `Missing end marker: ${endMarker}`);
    return appJs.slice(start, end);
  };

  const escSrc = sliceBetween("function esc(s) {", "function isTailscaleIpHost");
  const mdUtilsSrc = sliceBetween("function highlightAgyCode(", "async function fetchAgyQuickInfo");
  const tableUtilsSrc = sliceBetween("function splitMdTableRow(", "function renderReadmeMarkdown(");

  const sandbox = {
    URL,
    RegExp,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    Math,
    Object,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    escSrc + "\n" + tableUtilsSrc + "\n" + mdUtilsSrc,
    sandbox,
    { filename: "agent/public/app.js (markdown-helpers)" }
  );
  return sandbox;
}

test("agent/public/app.js parses with valid JavaScript syntax and index.html loads split assets", () => {
  assert.doesNotThrow(() => {
    new vm.Script(appJs, { filename: "agent/public/app.js" });
  });
  assert.match(indexHtml, /\/agent-ui\/styles\.css/);
  assert.match(indexHtml, /\/agent-ui\/app\.js/);
  assert.doesNotMatch(indexHtml, /<style\b/i);
});

test("formatAgyMarkdown renders full GFM tables with alignment, escaped pipes, inline code pipes, and short separators", () => {
  const { formatAgyMarkdown } = loadChatMarkdownHelpers();
  const md = [
    "| App | Port | Flags | Notes |",
    "| :--- | :---: | ---: | - |",
    "| `home-hub` | 3100 | `a \\| b` | Escaped pipe \\| works |",
    "| `waymark` | 3000 | **fast** | [link](https://example.com) |",
  ].join("\n");

  const html = formatAgyMarkdown(md);
  assert.match(html, /<div class="agy-table-card">/);
  assert.match(html, /4 cols &middot; 2 rows/);
  assert.match(html, /<table class="agy-table">/);
  assert.match(html, /<th style="text-align:left">App<\/th>/);
  assert.match(html, /<th style="text-align:center">Port<\/th>/);
  assert.match(html, /<th style="text-align:right">Flags<\/th>/);
  assert.match(html, /<td>|style="text-align:left"><code>home-hub<\/code><\/td>/);
  assert.match(html, /<code>a \| b<\/code>/);
  assert.match(html, /Escaped pipe \| works/);
  assert.match(html, /<strong>fast<\/strong>/);
  assert.match(html, /<a href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer">link<\/a>/);
  assert.match(html, /copyAgyTable\(this,'csv'\)/);
  assert.match(html, /copyAgyTable\(this,'md'\)/);
  assert.doesNotMatch(html, /<br><div class="agy-table-card">/);
});

test("formatAgyMarkdown safely renders unclosed streaming fences and highlights JS, JSON, Bash, Python, and Diff", () => {
  const { formatAgyMarkdown } = loadChatMarkdownHelpers();

  const jsHtml = formatAgyMarkdown("```js\nconst x = 42; // hi\nfunction run(a) { return 'ok'; }\n```");
  assert.match(jsHtml, /<span class="tok-kw">const<\/span>/);
  assert.match(jsHtml, /<span class="tok-num">42<\/span>/);
  assert.match(jsHtml, /<span class="tok-com">\/\/ hi<\/span>/);
  assert.match(jsHtml, /<span class="tok-fn">run<\/span>/);
  assert.match(jsHtml, /<span class="tok-str">'ok'<\/span>/);

  const diffHtml = formatAgyMarkdown("```diff\n@@ -1,2 +1,2 @@\n-oldLine()\n+newLine()\n```");
  assert.match(diffHtml, /<span class="tok-hunk">@@ -1,2 \+1,2 @@<\/span>/);
  assert.match(diffHtml, /<span class="tok-del">-oldLine\(\)<\/span>/);
  assert.match(diffHtml, /<span class="tok-add">\+newLine\(\)<\/span>/);

  const jsonHtml = formatAgyMarkdown('```json\n{"ok": true, "port": 8080}\n```');
  assert.match(jsonHtml, /<span class="tok-key">&quot;ok&quot;<\/span>/);
  assert.match(jsonHtml, /<span class="tok-kw">true<\/span>/);
  assert.match(jsonHtml, /<span class="tok-num">8080<\/span>/);

  const streamHtml = formatAgyMarkdown("```python\ndef hello():\n  print('live')", { streaming: true });
  assert.match(streamHtml, />streaming</);
  assert.match(streamHtml, /<span class="tok-kw">def<\/span>/);
  assert.match(streamHtml, /<span class="tok-str">'live'<\/span>/);
});

test("formatAgyMarkdown protects XSS, neutralizes javascript: links, and preserves snake_case and inline code", () => {
  const { formatAgyMarkdown } = loadChatMarkdownHelpers();
  const md = [
    'Test <script>alert(1)</script> and `**not_bold**` and ``a `b` c``.',
    "",
    "Identifier `my_snake_case_var` and plain my_snake_case_var stay unitalicized.",
    "",
    "Bad [click](javascript:alert(1)) vs [file](file:///tmp/app/ui.html#L10-L20).",
  ].join("\n");

  const html = formatAgyMarkdown(md);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /<code>\*\*not_bold\*\*<\/code>/);
  assert.match(html, /<code>a `b` c<\/code>/);
  assert.match(html, /plain my_snake_case_var stay/);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.match(html, /class="agy-file-pill" data-path="\/tmp\/app\/ui\.html#L10-L20"/);
});

test("formatAgyMarkdown renders headings 1-6, nested lists, task lists, blockquotes, and GitHub alerts without stray <br>", () => {
  const { formatAgyMarkdown } = loadChatMarkdownHelpers();
  const md = [
    "# H1 Title",
    "#### H4 Sub",
    "---",
    "- [x] Done task",
    "- [ ] Open task",
    "  1. Nested step",
    "",
    "> [!WARNING]",
    "> Watch **out** for `port 8080`",
  ].join("\n");

  const html = formatAgyMarkdown(md);
  assert.match(html, /<h1>H1 Title<\/h1>/);
  assert.match(html, /<h4>H4 Sub<\/h4>/);
  assert.match(html, /<hr>/);
  assert.match(html, /<ul class="agy-task-list">/);
  assert.match(html, /agy-task-box checked/);
  assert.match(html, /<ol><li>Nested step<\/li><\/ol>/);
  assert.match(html, /<blockquote class="agy-alert-warning">/);
  assert.match(html, /<div class="agy-alert-title">WARNING<\/div>/);
  assert.match(html, /<strong>out<\/strong>/);
  assert.doesNotMatch(html, /<h1>H1 Title<\/h1><br>/);
  assert.doesNotMatch(html, /<hr><br>/);
});
