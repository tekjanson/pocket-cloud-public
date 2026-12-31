"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");

const {
  resolveSafeArtifactPath,
  listLocalCelSheets,
  buildEffectivePrompt,
} = require("../../agent/agy-core");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const AGENT_PUB = path.join(REPO_ROOT, "agent", "public");

function loadEmbedsAndMarkdownSandbox() {
  const appJs = fs.readFileSync(path.join(AGENT_PUB, "app.js"), "utf8");
  const embedsJs = fs.readFileSync(path.join(AGENT_PUB, "agy-embeds.js"), "utf8");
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
    JSON,
    encodeURIComponent,
    decodeURIComponent,
    location: { hostname: "pocket-cloud.local", origin: "http://pocket-cloud.local:8080" },
    overview: { apps: [] },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(escSrc, sandbox, { filename: "agent/public/app.js (esc)" });
  vm.runInContext(embedsJs, sandbox, { filename: "agent/public/agy-embeds.js" });
  vm.runInContext(tableUtilsSrc + "\n" + mdUtilsSrc, sandbox, { filename: "agent/public/app.js (markdown)" });
  return sandbox;
}

test("all new AGY embed & 3D viewer assets exist, parse cleanly, and follow Pocket Cloud HTML laws", () => {
  const files = [
    "agy-embeds.js",
    "agy-3d-viewer.html",
    "agy-3d-viewer.js",
    "agy-3d-viewer.css",
    "index.html",
    "app.js",
    "styles.css",
  ];
  for (const f of files) {
    assert.ok(fs.existsSync(path.join(AGENT_PUB, f)), `Missing agent/public/${f}`);
  }

  new vm.Script(fs.readFileSync(path.join(AGENT_PUB, "agy-embeds.js"), "utf8"), { filename: "agy-embeds.js" });
  new vm.Script(fs.readFileSync(path.join(AGENT_PUB, "app.js"), "utf8"), { filename: "app.js" });
  execFileSync(process.execPath, ["--check", path.join(AGENT_PUB, "agy-3d-viewer.js")], { stdio: "pipe" });

  const viewerHtml = fs.readFileSync(path.join(AGENT_PUB, "agy-3d-viewer.html"), "utf8");
  assert.doesNotMatch(viewerHtml, /<style\b/i);
  assert.doesNotMatch(viewerHtml, /\bstyle\s*=/i);
  assert.match(viewerHtml, /\/shared-ui\/tokens\.css/);
  assert.match(viewerHtml, /type="importmap"/);
  assert.match(viewerHtml, /\/cad-studio\/vendor\/three\/three\.module\.js/);
  assert.equal((viewerHtml.match(/<h1\b/gi) || []).length, 1);
  for (const m of viewerHtml.matchAll(/<button\b([^>]*)>/gi)) {
    assert.match(m[1], /type="button"/i, "Every button in agy-3d-viewer.html must declare type=\"button\"");
  }

  const indexHtml = fs.readFileSync(path.join(AGENT_PUB, "index.html"), "utf8");
  assert.match(indexHtml, /id="agyEmbedModal"/);
  assert.match(indexHtml, /id="agyAppPickerModal"/);
  assert.match(indexHtml, /<script src="\/agent-ui\/agy-embeds\.js"><\/script>/);
  assert.ok(
    indexHtml.indexOf("/agent-ui/agy-embeds.js") < indexHtml.indexOf("/agent-ui/app.js"),
    "agy-embeds.js must load before app.js"
  );
  assert.doesNotMatch(indexHtml, /\bstyle\s*=/i);
});

test("AgyEmbeds normalizes cluster URLs across localhost, LAN, Tailscale, and pocket-cloud.local", () => {
  const { AgyEmbeds } = loadEmbedsAndMarkdownSandbox();
  assert.equal(AgyEmbeds.normalizeClusterUrl("http://pocket-cloud.local:8080/cad-studio/?project=my-box"), "/cad-studio/?project=my-box");
  assert.equal(AgyEmbeds.normalizeClusterUrl("http://127.0.0.1:4700/video-studio/stage-preview/p1/s1/"), "/video-studio/stage-preview/p1/s1/");
  assert.equal(AgyEmbeds.normalizeClusterUrl("http://192.168.1.1:3500/?project=clamp"), "/cad-studio/?project=clamp");
  assert.equal(AgyEmbeds.normalizeClusterUrl("http://100.64.0.34:8080/waymark/"), "/waymark/");
  assert.equal(AgyEmbeds.normalizeClusterUrl("https://evil.example.com/cad-studio/?project=x"), null);
  assert.equal(AgyEmbeds.normalizeClusterUrl("javascript:alert(1)"), null);
});

test("formatAgyMarkdown + AgyEmbeds renders explicit pocket-embed blocks, handles streaming & XSS, and falls back on bad JSON", () => {
  const { formatAgyMarkdown } = loadEmbedsAndMarkdownSandbox();

  const md = [
    "```pocket-embed",
    '{"app":"cad-studio","projectId":"bayonet-clamp","title":"<script>x</script> Clamp"}',
    "```",
    "",
    "```embed",
    '[{"app":"video-studio","projectId":"demo","sceneId":"s1"},{"app":"waymark","url":"/waymark/"}]',
    "```",
    "",
    "```pocket-embed",
    "{bad json",
    "```",
  ].join("\n");

  const html = formatAgyMarkdown(md);
  assert.match(html, /agy-embed-kind-cad-3d/);
  assert.match(html, /bayonet-clamp/);
  assert.doesNotMatch(html, /<script>x<\/script>/);
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt; Clamp/);
  assert.match(html, /agy-embed-kind-video-stage/);
  assert.match(html, /agy-embed-kind-app-frame/);
  assert.match(html, /agy-code-wrap/, "Invalid JSON pocket-embed must fall back to a code block");

  const streamHtml = formatAgyMarkdown("```pocket-embed\n{\"app\":\"cad-studio\"", { streaming: true });
  assert.match(streamHtml, /Preparing interactive preview/);

  const xssHtml = formatAgyMarkdown('```pocket-embed\n{"kind":"app-frame","url":"javascript:alert(1)"}\n```');
  assert.doesNotMatch(xssHtml, /agy-embed-card/);
  assert.doesNotMatch(xssHtml, /(?:href|src)\s*=\s*["']?javascript:/i);
  assert.match(xssHtml, /agy-code-wrap/, "Rejected unsafe pocket-embed must remain inert escaped code");
});

test("formatAgyMarkdown renders inline ![alt](url) images, videos, audio, and 3D models safely", () => {
  const { formatAgyMarkdown } = loadEmbedsAndMarkdownSandbox();
  const md = [
    "![Preview](http://pocket-cloud.local:8080/vision-lab/api/gallery/img1.png)",
    "![Clip](file:///home/u/.cluster/data/video-studio/projects/p1/builds/r1/video.mp4)",
    "![Voice](file:///home/u/.cluster/data/video-studio/projects/p1/audio.wav)",
    "![Clamp](file:///home/u/.cluster/cad-studio/projects/c1/builds/latest/model.glb)",
    "![Bad](javascript:alert(1))",
  ].join("\n\n");

  const html = formatAgyMarkdown(md);
  assert.match(html, /<figure class="agy-inline-media-fig"/);
  assert.match(html, /src="\/vision-lab\/api\/gallery\/img1\.png"/);
  assert.match(html, /<video class="agy-embed-video"/);
  assert.match(html, /\/api\/agy\/artifact\?path=/);
  assert.match(html, /<audio class="agy-embed-audio"/);
  assert.match(html, /agy-embed-kind-model-3d/);
  assert.doesNotMatch(html, /javascript:/i);
});

test("AgyEmbeds auto-detects apps, CAD/Video/Cel/Vision outputs, tool calls, deduplicates, and caps at 4", () => {
  const { AgyEmbeds } = loadEmbedsAndMarkdownSandbox();
  const msg = {
    text: [
      "Built http://pocket-cloud.local:8080/cad-studio/?project=my-clamp and previewed",
      "http://127.0.0.1:4700/video-studio/stage-preview/ghost-light/intro/",
      "Cel sheet: `/home/user/.cluster/data/cel-sheets/cat-milo/cat-milo-cel12-preview.webp`",
      "Vision: /vision-lab/api/gallery/g123",
      "Also see /waymark/ and /home-hub/ and /blink-breaker/",
      "```pocket-embed",
      '{"app":"cad-studio","projectId":"my-clamp"}',
      "```",
    ].join("\n"),
    tools: [
      { name: "cluster_cad", params: '{"action":"build","projectId":"my-clamp"}' },
      { name: "cluster_cad", params: '{"action":"build","projectId":"second-part"}' },
      { name: "cluster_video", params: '{"action":"get","projectId":"vid-proj-1"}' },
    ],
  };

  const found = AgyEmbeds.extractAutoEmbeds(msg);
  const keys = found.map((s) => AgyEmbeds.canonicalEmbedKey(s));
  // Explicit pocket-embed for my-clamp must be deduplicated out
  assert.ok(!keys.includes("cad-3d:my-clamp:"), "Should deduplicate explicit embed my-clamp");
  assert.ok(keys.includes("cad-3d:second-part:"));
  assert.ok(keys.includes("video-project:vid-proj-1"));
  assert.ok(keys.includes("video-stage:ghost-light:intro"));
  assert.ok(keys.includes("cel-sheet:cat-milo"));
  assert.ok(keys.includes("image:/vision-lab/api/gallery/g123"));
  assert.ok(keys.includes("app-frame:waymark:/waymark/"));
  assert.ok(keys.includes("app-frame:home-hub:/home-hub/"));
  assert.ok(keys.includes("app-frame:blink-breaker:/blink-breaker/"));

  const html = AgyEmbeds.renderAutoEmbedsHtml(msg);
  assert.match(html, /agy-embeds-more/);
  assert.match(html, /Show \d+ more app previews?/);
});

test("resolveSafeArtifactPath enforces roots, extension allowlist, sensitive path blocks, and symlink escape protection", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-art-test-"));
  try {
    const homeDir = path.join(tmp, "home");
    const clusterDir = path.join(homeDir, ".cluster");
    const wsDir = path.join(tmp, "workspace");
    const outsideDir = path.join(tmp, "outside");
    const dataDir = path.join(clusterDir, "data");
    const celDir = path.join(dataDir, "cel-sheets", "cat-milo");
    const cadDir = path.join(clusterDir, "cad-studio", "projects", "box");
    const upDir = path.join(clusterDir, "agy-uploads", "s1");

    for (const d of [celDir, cadDir, upDir, wsDir, outsideDir, path.join(wsDir, ".git")]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const okImg = path.join(upDir, "pic.png");
    const okGlb = path.join(cadDir, "model.glb");
    const okCelJson = path.join(celDir, "cat-milo-cel12.json");
    const okCelPng = path.join(celDir, "cat-milo-cel12.png");
    const okCelWebp = path.join(celDir, "cat-milo-cel12-preview.webp");
    const wsImg = path.join(wsDir, "shot.webp");
    const wsJson = path.join(wsDir, "package.json");
    const wsJs = path.join(wsDir, "evil.js");
    const wsEnv = path.join(wsDir, ".env");
    const wsGitCfg = path.join(wsDir, ".git", "config");
    const wsPem = path.join(wsDir, "server.pem");
    const outsideImg = path.join(outsideDir, "secret.png");
    const symlinkEscape = path.join(upDir, "escape.png");

    fs.writeFileSync(okImg, Buffer.from("pngdata"));
    fs.writeFileSync(okGlb, Buffer.from("glbdata"));
    fs.writeFileSync(okCelJson, JSON.stringify({ name: "Milo", fps: 12, frames: [{ x: 0, y: 0, w: 64, h: 64 }] }));
    fs.writeFileSync(okCelPng, Buffer.from("sheet"));
    fs.writeFileSync(okCelWebp, Buffer.from("webp"));
    fs.writeFileSync(wsImg, Buffer.from("webp"));
    fs.writeFileSync(wsJson, "{}");
    fs.writeFileSync(wsJs, "alert(1)");
    fs.writeFileSync(wsEnv, "SECRET=1");
    fs.writeFileSync(wsGitCfg, "[core]");
    fs.writeFileSync(wsPem, "KEY");
    fs.writeFileSync(outsideImg, Buffer.from("nope"));
    fs.symlinkSync(outsideImg, symlinkEscape);

    const opts = { homeDir, clusterDir, workspaceRoots: [wsDir] };

    assert.equal(resolveSafeArtifactPath(`file://${okImg}`, opts).ok, true);
    assert.equal(resolveSafeArtifactPath(okGlb, opts).category, "model-3d");
    assert.equal(resolveSafeArtifactPath(okCelJson, opts).category, "json");
    assert.equal(resolveSafeArtifactPath(wsImg, opts).category, "image");
    assert.equal(resolveSafeArtifactPath(`~/.cluster/agy-uploads/s1/pic.png`, opts).ok, true);

    assert.equal(resolveSafeArtifactPath(wsJson, opts).ok, false, "Workspace JSON must be blocked");
    assert.equal(resolveSafeArtifactPath(wsJs, opts).ok, false, "JS files must be blocked");
    assert.equal(resolveSafeArtifactPath(wsEnv, opts).ok, false, ".env must be blocked");
    assert.equal(resolveSafeArtifactPath(wsGitCfg, opts).ok, false, ".git must be blocked");
    assert.equal(resolveSafeArtifactPath(wsPem, opts).ok, false, ".pem must be blocked");
    assert.equal(resolveSafeArtifactPath(outsideImg, opts).ok, false, "Outside root must be blocked");
    assert.equal(resolveSafeArtifactPath(symlinkEscape, opts).ok, false, "Symlink escape must be blocked");
    assert.equal(resolveSafeArtifactPath(`${upDir}/../../outside/secret.png`, opts).ok, false);
    assert.equal(resolveSafeArtifactPath(path.join(upDir, "missing.png"), opts).status, 404);

    const sheets = listLocalCelSheets(clusterDir);
    assert.equal(sheets.length, 1);
    assert.equal(sheets[0].id, "cat-milo");
    assert.equal(sheets[0].fps, 12);
    assert.ok(sheets[0].previewPath.endsWith("cat-milo-cel12-preview.webp"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildEffectivePrompt includes compact Rich UI hint when cluster context is injected", () => {
  const out = buildEffectivePrompt({
    cleanPrompt: "Show me the CAD Studio model for the clamp",
    getClusterContext: () => "Fleet: 12/17 online",
  });
  assert.equal(out.injected, true);
  assert.match(out.effectivePrompt, /pocket-embed/);
  assert.match(out.effectivePrompt, /CAD Studio 3D models/);
});

test("agent/index.js implements /api/agy/artifact (with Range & CSP) and /api/agy/app-outputs behind auth", () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "agent", "index.js"), "utf8");
  assert.match(src, /p === "\/api\/agy\/artifact"/);
  assert.match(src, /p === "\/api\/agy\/app-outputs"/);
  assert.match(src, /"Content-Security-Policy": "default-src 'none'; sandbox"/);
  assert.match(src, /"Accept-Ranges": "bytes"/);
  assert.match(src, /res\.writeHead\(206,/);
  assert.match(src, /"content-range"/);
  assert.match(src, /"\.mjs": "application\/javascript; charset=utf-8"/);
});
