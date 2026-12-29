# GitHub Stage Patterns (`htmlSrc` + `StageKit`)

Every custom GitHub scene runs inside Video Studio's deterministic 30fps `renderTimeDrivenHtml` runner (`1280x720` for `16:9`, `1080x1920` for `9:16`). Never use `requestAnimationFrame`, `setTimeout`, CSS `@keyframes`, or CSS `transition`.

## 1. Repo Overview Card (`StageKit.repoCardHtml`)

Use on Scene 1 (`hook`) or Scene 2 (`problem`) to introduce the repository with counting star/fork badges and its latest release tag:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=1280,height=720,initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1280px; height: 720px; overflow: hidden;
    background: radial-gradient(ellipse at 50% 42%, #141c2f 0%, #090c14 72%, #05070b 100%);
    font-family: "Inter", "DejaVu Sans", system-ui, sans-serif;
    color: #f8fafc;
    display: flex; align-items: center; justify-content: center;
  }
  .stage-wrap { width: 960px; display: flex; flex-direction: column; gap: 22px; }
  .kicker { font-size: 14px; font-weight: 800; letter-spacing: 0.16em; text-transform: uppercase; color: #38bdf8; }
</style>
<script src="/vendor/stage-kit.js"></script>
</head>
<body>
  <div class="stage-wrap">
    <div class="kicker">OPEN SOURCE SPOTLIGHT</div>
    <div id="repoMount"></div>
  </div>
<script>
(function () {
  const S = window.StageKit;
  let cardEl = null;
  window.__init = async function () {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    const mount = document.getElementById("repoMount");
    mount.innerHTML = S.repoCardHtml({
      slug: "owner/repo",
      description: "Fast local-first tool explained clearly.",
      stars: 14200,
      forks: 980,
      language: "Rust",
      tag: "v2.1.0",
      license: "MIT",
      accent: "#38bdf8"
    });
    cardEl = document.getElementById("skRepoCard");
  };
  window.__seek = function (sec, prog) {
    S.stepRepoCard(cardEl, prog, 0.05, 0.72);
  };
})();
</script>
</body>
</html>
```

## 2. Animated Code / Changelog Diff (`StageKit.diffViewerHtml`)

Use in `changelog` and `coach` scenes to reveal concrete `+` / `-` changes or config updates line-by-line in sync with narration:

```js
mount.innerHTML = S.diffViewerHtml({
  filename: "src/config.ts",
  additions: 14,
  deletions: 4,
  lines: [
    " export const defaults = {",
    "-  cacheMode: 'memory',",
    "+  cacheMode: 'sqlite-wal',",
    "+  maxWorkers: 8,",
    " };"
  ]
});
const diffEl = document.getElementById("skDiffViewer");
// inside window.__seek:
S.stepDiffViewer(diffEl, prog, 0.08, 0.86);
```

## 3. Release Timeline (`StageKit.releaseTimelineHtml`)

Use for version progression (`v1.2 → v1.3 → v2.0`) or a multi-step coaching workflow:

```js
mount.innerHTML = S.releaseTimelineHtml({
  accent: "#f59e0b",
  items: [
    { tag: "v1.3.0", date: "2026-10-12", summary: "Added streaming parser & zero-copy buffers" },
    { tag: "v1.4.0", date: "2026-11-19", summary: "Plugin SDK + deterministic test runner" },
    { tag: "v2.0.0", date: "2026-12-10", summary: "2.4x faster indexing + SQLite WAL persistence" }
  ]
});
const tlEl = document.getElementById("skReleaseTimeline");
// inside window.__seek:
S.stepReleaseTimeline(tlEl, prog, 0.08, 0.88);
```

## 4. Closing Repo Attribution (`StageKit.outroStripHtml`)

Always mount `StageKit.outroStripHtml()` on the closing `cta` scene (automatically picks up `window.__BRAND__`, which resolves to the inspected `meta.repoUrl`):

```js
ctaFooter.innerHTML = S.outroStripHtml({ tagline: "GITHUB REPOSITORY · CHECK IT OUT" });
const outroEl = document.getElementById("skOutroStrip");
// inside window.__seek:
S.stepOutroStrip(outroEl, prog, 0.35, 0.68);
```
