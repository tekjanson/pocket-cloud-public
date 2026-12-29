# Custom Animated HTML Stages (`htmlSrc`)

Use `motion-html` with `"template": "custom"` and `"htmlSrc": "scene1-action.html"` as the default visual stage — compositing **Nano Banana painted background plates and chroma-keyed RGBA sprites** (see [layered-sprite-pipeline.md](./layered-sprite-pipeline.md)), Three.js `.glb` CAD models, live handwriting/word reveals, or `StageKit` GitHub/UI overlays instead of static stills or hand-coded SVG cartoon characters.

## 1. Runtime & Asset Serving Rules

- Video Studio's `renderTimeDrivenHtml` serves a local HTTP root during Playwright frame capture:
  - `/vendor/stage-kit.js` → `StageKit` helpers (`clamp`, `lerp`, `easeOutCubic`, `easeInOut`, `phase`, `awaitStageImages`, `layeredStageCss`, `stepCameraLayer`, `stepCameraBeats`, `stepSpriteActor`, `stepPoseSwap`, `stepSyncedPoseSwap`, `findWordTime`, `cuePhase`, `cuePulse`, `GLYPHS`, `buildHandwritingPaths`, `stepStrokePaths`, `stylusDefsSvg`, `stylusGroupSvg`, `positionStylus`, `buildWordSpans`, `stepWordSpans`, `githubIconSvg`, `outroStripCss`, `outroStripHtml`, `stepOutroStrip`, `repoCardHtml`, `stepRepoCard`, `diffViewerHtml`, `stepDiffViewer`, `releaseTimelineHtml`, `stepReleaseTimeline`)
  - `window.__WORDS__` → aligned spoken segment timestamps (`[{ start, end, text }]`) injected automatically before `window.__init()`
  - `window.__VIDEO_GRAPH__` → resolved Story Knowledge Graph cue timestamps (`{ cues: { <cueKey>: prog | { sec, prog, keyword, matched } } }`) injected automatically before `window.__init()`
  - `window.__BRAND__` → resolved creator branding object (`{ githubHandle, displayHandle, repoUrl, displayRepoUrl, spokenHandle, tagline }`) automatically injected before `window.__init()`
  - `/vendor/three/three.module.js` & `/vendor/three/addons/...` → vendored Three.js ES modules (`GLTFLoader`, etc.)
  - `/assets/<file>` → any file staged in `~/.cluster/data/video-studio/projects/<projectId>/assets/` (`.otf`, `.ttf`, `.woff2`, `.glb`, `.png`, `.jpg`, `.svg`, `.js`, `.css`)
- **Cache invalidation is automatic:** `assembler.js` hashes both the referenced `htmlSrc` file and every `/assets/<file>` path referenced inside it into the scene's `visualHash`, so editing `assets/scene3.html` or swapping a sprite PNG only re-renders the affected scene while reusing all cached audio and unchanged scenes.

## 2. Non-Negotiable Determinism Rules

`renderTimeDrivenHtml` steps frame-by-frame faster or slower than wall-clock time:
1. **Never use `requestAnimationFrame`, `setTimeout`, CSS `@keyframes`, or CSS `transition`.**
2. Implement `window.__init = async function () { ... }`:
   - Return a Promise awaiting `document.fonts.ready`, any `<img>` decode, and any `GLTFLoader.loadAsync(...)`.
   - Build SVG handwriting paths / word spans / Three.js scene before frame 0.
3. Implement `window.__seek = function (sec, prog, amp) { ... }`:
   - Compute **every** transform, opacity, `strokeDashoffset`, clip-path, and Three.js `renderer.render(scene, camera)` purely from `(sec, prog, amp)` (`prog` runs `0.0 → 1.0`).
4. **Three.js WebGL requirement:** Always pass `preserveDrawingBuffer: true` to `new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true })` so headless Chromium screenshots never capture an empty cleared buffer.
5. **Dark-studio luma ceiling:** Frame bright paper/UI surfaces inside a matte dark obsidian studio desk (`#090c14`–`#151b28`) so scene `meanLuma` stays around `45–110` (must stay `<= 165`).
6. **Zero floating magic-dust dots, zero hand-coded SVG cartoon characters & Standard 2D Pattern:** Animate Nano Banana transparent RGBA sprites using the **Standard 2D Animation Pattern** (`scene-slicer.py` + `lib/rig-archetypes.js` + `StageKit.createSkinnedActor`/`stepSkinnedActor` + `createLifeController`/`stepLifeController` + `stepLocomotion` + `turnScaleX` + `stepDualPoseActor` + `stepEyeLife` + `lib/story-agents.js` + `createStoryAgent`/`stepStoryAgent`/`aimHeadAt`/`stepWorldProp`). Legacy flat `stepSpriteActor` wobbles are deprecated for character animation; reserve inline SVG for typography, subtle lighting/constellation accents, eye overlays, stylus strokes, and data diagrams.
7. **Word-to-motion timestamp sync & 4–6s visual beats:** Every `htmlSrc` stage (`>= 4s`) should drive sprite reactions, pose cross-fades, and camera shifts from spoken word timestamps (`window.__WORDS__` / `window.__VIDEO_GRAPH__`):
   - `StageKit.findWordTime(keyword, { fallbackProg, words, cues })` → `{ sec, prog, matched, source }`
   - `StageKit.cuePhase(sec, keywordOrCueKey, { leadSec, durationSec, fallbackProg, target })` → eased `0..1` transition locked to spoken onset (records cue telemetry automatically)
   - `StageKit.cuePulse(sec, keywordOrCueKey, { leadSec, durationSec, fallbackProg, target })` → smooth `0 -> 1 -> 0` emphasis pulse at the spoken word
   - `StageKit.stepSyncedPoseSwap(fromEl, toEl, sec, keywordOrCueKey, opts)` → pose cross-fade timed to spoken word onset
   - `StageKit.stepCameraBeats(bgEl, sec, [{ atSec?, keyword?, scale, x, y, transitionSec? }], opts)` → multi-beat eased camera framing shifts spaced every `4–6s` with subtle continuous drift (never frozen, never jittering)
8. **Photorealistic hardware + live `matrix3d` perspective projection:** To animate directly on an angled tablet/paper photograph (`<img src="/assets/hero.jpg">`), measure the 4 screen corners in `1280x720` space, solve `const H = StageKit.solveHomography(W, H, quad)`, apply `transform-origin: 0 0; transform: StageKit.homographyToCssMatrix3d(H); mix-blend-mode: multiply;` to the live `W×H` canvas/div, and track the upright stylus nib via `StageKit.projectPoint(H, tip.x, tip.y)` inside a unified `.camera-rig` dolly!
9. **Closing-loop GitHub CTA banner:** In your closing `cta` scene's `htmlSrc`, inject `${S.outroStripHtml()}` into a `#ctaFooter` container inside `window.__init` (automatically reading `window.__BRAND__`, or pass `{ repoUrl, handle, accent }`), and drive its deterministic entrance + sheen sweep in `window.__seek` via `S.stepOutroStrip(document.getElementById("skOutroStrip"), prog, 0.45, 0.72)`.

## 3. Minimal Starter Template (`1280x720` Logical Stage)

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=1280,height=720,initial-scale=1" />
<style>
  @font-face {
    font-family: "DiaryCursive";
    src: url("/assets/cursive.otf") format("opentype");
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1280px; height: 720px; overflow: hidden;
    background: radial-gradient(ellipse at 50% 45%, #161c29 0%, #090c14 70%, #05070b 100%);
    font-family: "Inter", "DejaVu Sans", system-ui, sans-serif;
    color: #f8fafc;
  }
  .word { display: inline-block; margin-right: 8px; opacity: 0; }
  .pen-layer { position: absolute; inset: 0; pointer-events: none; }
</style>
<script src="/vendor/stage-kit.js"></script>
</head>
<body>
  <svg id="hwSvg" width="1280" height="720" viewBox="0 0 1280 720"></svg>
  <div id="replyBox"></div>
  <svg id="penLayer" class="pen-layer" viewBox="0 0 1280 720"></svg>
<script>
(function () {
  const S = window.StageKit;
  let hw = { strokes: [], totalLen: 0 };
  let words = [];
  let penEl = null, shadowEl = null;

  window.__init = async function () {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    const penLayer = document.getElementById("penLayer");
    penLayer.innerHTML = S.stylusDefsSvg() + S.stylusGroupSvg("stylusPen");
    penEl = document.getElementById("stylusPen");
    shadowEl = document.getElementById("stylusPenShadow");

    hw = S.buildHandwritingPaths(document.getElementById("hwSvg"), "Hello world", 220, 220, 36);
    words = S.buildWordSpans(document.getElementById("replyBox"), "Reply text here.", "word");
  };

  window.__seek = function (sec, prog) {
    const drawFrac = S.phase(prog, 0.05, 0.50);
    const { tip, endPt } = S.stepStrokePaths(hw.strokes, hw.totalLen, drawFrac);
    const pt = tip || endPt;
    S.positionStylus(penEl, shadowEl, pt.x, pt.y, { opacity: prog < 0.55 ? 1 : 0, lifted: !tip });
    S.stepWordSpans(words, prog, 0.55, 0.92);
  };
})();
</script>
</body>
</html>
```
*(Note: Keep any `<svg>` positioning in `<style>` classes rather than inline `style=` if adapting into repo code; standalone project asset files in `~/.cluster/data/video-studio/projects/.../assets/` are outside the repo DOM audit.)*

## StageKit Living Animation v3 Engines (`window.__STAGE_TELEMETRY__`)
- **True Multi-Layer Parallax Camera (`stepParallaxCamera`):** Drive independent depth-plane containers (`[{ id, el, depthPlane, parallax, scaleMult }]`) with eased camera beats so `bg-far` (`0.20x`), `mid` (`0.56x`), `fg/stage` (`1.00x`), `bubbles` (`1.32x`), and `fg-frame` (`1.60x`) move at distinct real 3D speeds recorded in `window.__STAGE_TELEMETRY__.parallaxLayers` (`parallaxSpread >= 0.25`).
- **Independent Per-Sprite Acting Tracks (`createActorTrack`, `stepActorTrack`):** Author species-specific state timelines (`idle-still`, `swim-to-mark`, `deliver-setup`, `beat-pause`, `punchline-react`) with distinct `phaseSeed`, travel distances, easing curves, `meshAmp`, `rigAmp`, and per-bone `boneAmps` stillness maps recorded in `window.__STAGE_TELEMETRY__.actorTracks`.
- **Articulated Skeletons (`createRig`, `stepRig`, `aimBoneAt`, `cueImpulse`):** Attach `data-bone="<id>"` and `data-pivot="0.5 0.9"` inside a `[data-actor]` wrapper. `createRig(rootEl, spec)` registers the skeleton in `window.__STAGE_TELEMETRY__.rigs`, applies `transform-origin`, and `stepRig(rig, sec, { boneAmps })` drives hierarchical oscillations with child `phaseDelayRad` follow-through, per-bone stillness gating (e.g. `legs: 0` when planted), and damped-spring `cueImpulse` hits.
- **WebGL2 Organic Mesh Deformer (`createLivingMesh`, `stepLivingMesh`):** Deforms any sprite across a `24x24` grid with `preserveDrawingBuffer: true` (plus deterministic Canvas2D strip-warp fallback) using six modes: `swimWave`, `tentacleWave`, `wingFlap`, `softBodyPulse`, `eyeRotateMask`, and `fluidWarp`. Pass `phaseOffset` per creature so zero sprites deform in unison. Always call `await StageKit.awaitStageImages()` inside `window.__init` before rendering so detached mesh `Image()` textures finish decoding.
- **Multi-Actor Ecosystem & Mutual Interactions (`stepEcosystem`, `stepInteraction`):** Animate background/midground companions across distinct `depthPlane` layers (`"bg-far"`, `"mid"`, `"fg"`, `"fg-frame"`) and bind mutual `converge`, `evade`, `lookAt`, `handoff`, `syncReaction`, or `orbit` choreography recorded in `window.__STAGE_TELEMETRY__.interactions`.
