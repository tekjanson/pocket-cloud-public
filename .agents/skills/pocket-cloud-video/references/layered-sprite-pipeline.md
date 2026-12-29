# Nano Banana Multi-Layered 2D Sprite Animation Pipeline (Standard)

> **Gold-Standard Benchmark:** `small-hands-big-magic-layered` (**100/100 Grade A** consistency audit, `livingSceneCount: 4`, `maxJitterRatio: 0.11`, `minAsrRecall: 0.96`, `domIssueCount: 0`).
> Replaced pure code-drawn SVG vector cartoons (`small-hands-big-magic-draft`) and static `parallax-art` slideshows as the standard Pocket Cloud Video Studio visual pipeline.

## Why This Pipeline Works

1. **Zero character face/style drift at low token cost:** Instead of burning tokens generating dozens of full-scene frames or drawing clunky stick-figure SVGs in HTML/CSS, you generate **one hero anchor still**, **2–4 reusable empty painted background plates**, and **4–8 isolated character poses/props** on solid `#00FF00` chroma-green backdrops.
2. **Genuine storybook craft + smooth 30fps motion:** Rich gouache/watercolor/cinema illustration lives in the painted layers, while Chromium/Playwright renders deterministic 30fps word-synced camera beats (`StageKit.stepCameraBeats`), living actor breathing/tilting/bouncing (`StageKit.stepSpriteActor`), grounded contact shadows, word-triggered pose cross-fades (`StageKit.stepSyncedPoseSwap`, `StageKit.cuePhase`, `StageKit.cuePulse`), and crisp vector UI overlays (`StageKit.outroStripHtml`, `StageKit.repoCardHtml`, `StageKit.diffViewerHtml`).
3. **Budget discipline:** Reusing 2–4 plates and 4–8 sprites across 8–12 scenes covers an entire 3–5 minute video cleanly, and `assembler.js` (`collectHtmlSrcHashes`) hashes every `/assets/*` image referenced inside `htmlSrc` so editing a sprite or HTML stage invalidates only the affected scene.

---

## 5-Step Production Playbook

### Step 1: Generate One Hero Anchor Still (`image-generator`)
Generate a single textless `16:9` (or `9:16`) hero illustration first (`assets/thumb-hero.jpg`). This image locks your palette, brushwork, lighting, and character proportions for the entire project and also serves as `thumbnail.bgImage`.

**Prompt recipe:**
- Specify exact art medium & lighting (e.g., *"Warm twilight storybook gouache and colored-pencil illustration, cozy golden hearth glow, deep indigo shadows"*).
- Include strict negative constraints: *"CRITICAL: ZERO text, ZERO letters, ZERO words, ZERO UI chrome, ZERO watermarks."*
- Inspect with `read_file` before generating downstream assets.

### Step 2: Generate 2–4 Empty Painted Background Plates (`image-generator`)
Pass the hero anchor still as the style reference (`ReferenceImages`) and generate **completely empty** setting plates (`assets/bg-*.jpg`) matching your target aspect ratio (`16:9` or `9:16`).

**Prompt recipe:**
- *"Using <hero-still> as the exact art-style reference, depict an empty <setting>..."*
- *"CRITICAL: Completely empty room! NO people, NO characters, NO floating props that will be animated separately. ZERO text, ZERO letters, ZERO watermarks. Keep overall exposure moody twilight-dark (meanLuma ~45–110)."*
- Inspect each plate with `read_file` to ensure foreground floor/table areas are open for character/prop placement.

### Step 3: Generate Isolated `#00FF00` Chroma-Green Character Poses & Props (`image-generator`)
Pass the hero anchor still as the style reference to keep faces, outfits, and brushwork identical across scenes. Generate 2–3 reusable poses per recurring character (e.g. `sitting`, `reaching`, `joy`, `waving`) and key interactive props.

**Prompt recipe:**
- *"Using <hero-still> as the exact art-style reference for character design, outfit, and brushwork, draw ONLY <single character pose or prop> centered on a completely flat, solid, unlit neon green #00FF00 chroma-key background."*
- *"Full body visible with generous solid #00FF00 margin around all sides. NO floor shadow, NO ground plane, NO gradients in the green background, NO text, NO extra objects."*

### Step 4: Extract Halo-Free Transparent RGBA Sprites (`scripts/chroma-cutout.py`)
Run the reusable cutout CLI to convert raw `#00FF00` images into clean, despilled, auto-cropped RGBA PNGs (`<= 760px`) and build a dark-background QA contact sheet:

```bash
python3 apps/video-studio/scripts/chroma-cutout.py \
  --input-dir /path/to/raw_sprites \
  --output-dir ~/.cluster/data/video-studio/projects/<projectId>/assets \
  --border-only-match "remote,plant,circuit" \
  --contact-sheet /path/to/cutouts-check.png
```

- **Interior neon-green hole clearing (default):** Removes closed `#00FF00` gaps inside character arms/legs.
- **`--border-only` / `--border-only-match`:** Flood-fills from image borders only so props with intentional green details (e.g., a green button on a remote, leaves on a plant, green LEDs) keep their interior green intact.
- **2px soft edge feathering + green despill:** Prevents neon-green fringes against dark twilight backgrounds.
- **QA check:** Always inspect `cutouts-check.png` via `read_file` before writing HTML stages.

### Step 4b: Pin-Locked Angled Multi-Chunk Slicing & Torture Test (For Animated Rigs)
For articulated cut-paper rigs (optional stylistic alternative to WebGL2 Skeletal Mesh Skinning), **always use full-canvas pin-locked chunks** (`rig-chunk-slicer.py` + `rig-verify.py`):
```bash
python3 apps/video-studio/scripts/rig-chunk-slicer.py \
  --input assets/mantis-source.png --out-dir assets --name mantis --spec assets/mantis-spec.json
python3 apps/video-studio/scripts/rig-verify.py \
  --manifest assets/mantis-chunks.json --out-qa assets/mantis-torture-qa.png
```
- **Why:** Every output PNG keeps the full source canvas `[W, H]` (`0.00px` rest registration), expands at joint cuts (`overlapPx: 16-20`) with brass-brad socket disks, and masks the optional cream cut-paper rim strictly to the **exterior silhouette** (zero boxy internal cut seams).
- **Mandatory Torture Test:** `rig-verify.py` renders 5 extreme FK poses (`rest`, `all-min`, `all-max`, `s-wave-a`, `s-wave-b`) and **fails** if any pose splits into more connected islands than `rest`, leaves `<65%` opaque coverage under a pin, or opens a seam notch. Inspect `<name>-torture-qa.png` via `read_file` before rendering the video.
- **StageKit Pin-Lock:** Nest child `[data-bone]` elements inside their parent `[data-bone]` and pass `{ pinLocked: true, stopMotionFps: 15 }` to `StageKit.createRig()`. `life-rules.js` fails `vis-rig-pin-detached` if any pin detaches or drifts `>0.5px`.
### Step 4c: 2.5D Spatial Arena Maps & Seamless WebGL2 Skeletal Mesh Skinning (Eliminates Floating & Cut Seams)
Instead of cutting a sprite into rigid hinged pieces over a flat wallpaper:
```bash
python3 apps/video-studio/scripts/scene-slicer.py \
  --input assets/bg-arena-clash.jpg --spec assets/arena-clash-spec.json \
  --out-dir assets --name arena-clash
```
- **Chunked Backgrounds:** Produces `<name>-far.jpg` (overscaled vertically so shifting never creates stretched bars), `<name>-occluder-fg.png` (foreground rock/coral ledges rendered at `z=22` in front of fighters), `<name>-map.json` (`walkableFloor`, `walls`, `captionLane`, `anchors`), and `<name>-map-qa.png`.
- **Seamless Fluid Skinning:** Use `StageKit.createSkinnedActor` / `stepSkinnedActor` on ONE unbroken RGBA texture (`padNormX: 0.16, padNormY: 0.16`) with smooth Gaussian bone weights (`blendRadius: 0.14..0.18`). Drives real hierarchical FK with **zero scissor cuts, zero double-alpha overlaps, and zero detached limbs**.
- **Biological Weight & Grounding:** Drive bone angles via `StageKit.stepPoseTimeline` (calm hold → coil → explosive strike → follow-through settle) and anchor feet strictly to `walkableFloor` with `StageKit.placeOnStage(actorEl, shadowEl, state, sceneMap)` (`vis-actor-floating` fails if any `ground-walker` drifts `>14px` off the floor when not airborne).

- **Battle / Versus Helpers:** For **Paper-Cut Animal Arena** Shorts (`apps/video-studio/lib/versus-series.js`), use `StageKit.versusIntroHtml()`/`stepVersusIntro()`, `StageKit.battleHudHtml()`/`stepBattleHud()` (top safe zone clear of `shorts-pop` captions sitting in the dark foreground canyon trench `marginVRatio: 0.16`), `StageKit.computeHitImpact()`, and `music.track: "paper-battle.wav"`.

### Step 5: Composite Deterministic 30fps `motion-html` Stages (`assets/scene*.html`)
Use `/vendor/stage-kit.js` inside each `assets/sceneN.html` (`visual: { type: "motion-html", template: "custom", htmlSrc: "sceneN.html" }`).

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=1280,height=720,initial-scale=1" />
<script src="/vendor/stage-kit.js"></script>
<style id="stageKitBase"></style>
<style>
  .actor-a { left: 270px; bottom: 108px; width: 258px; height: 345px; }
  .actor-a .sk-contact-shadow { bottom: 4px; width: 220px; height: 38px; }
  .actor-a .sk-sprite { width: 258px; height: auto; }
  .actor-b { left: 740px; bottom: 114px; width: 224px; height: 242px; }
  .actor-b .sk-contact-shadow { bottom: 4px; width: 185px; height: 32px; }
  .actor-b .sk-sprite { width: 224px; height: auto; position: absolute; left: 0; bottom: 0; }
  .pose-hidden { opacity: 0; }
</style>
</head>
<body>
  <img id="bgLayer" class="sk-bg-layer" src="/assets/bg-living-room.jpg" alt="" />
  <div class="sk-vignette"></div>

  <div class="sk-header-card">
    <div class="sk-kicker">SCENE KICKER</div>
    <h1>Scene Headline</h1>
  </div>

  ## Full-Bleed Disney 12-Laws Cozy Story Template (`htmlSrc`)

Never put PowerPoint `.header-card`, `.story-panel` bullet cards, or `.beat-pill` subtitle bars in story scenes, and **NEVER strobe full-body character cutouts at 6–8fps**. Use `StageKit.stepShotCut` (`4.5–6.5s` calm cuts, close-ups `<= 1.38x`) paired with `StageKit.stepDisneyPose` (Hold → Anticipation → Ease Action → Follow-Through Settle), `StageKit.stepCartoonWalk` (`celFps: 3.0`), and `StageKit.stepDisneyGlow`:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=1280,height=720,initial-scale=1" />
<style id="stageKitBase"></style>
<style>
  .pose-stack { position: relative; width: 100%; height: 100%; }
  .pose-frame { position: absolute; left: 0; bottom: 0; width: 100%; height: auto; opacity: 0; }
</style>
<script src="/vendor/stage-kit.js"></script>
</head>
<body>
  <div id="shotStage" data-shot-id="wide-room" style="position:absolute;inset:0;overflow:hidden;">
    <img id="bgLayer" class="sk-bg-layer" src="/assets/bg-living-room.jpg" alt="" />
    <img id="bgClose" class="sk-bg-layer" src="/assets/bg-christmas-tree.jpg" alt="" style="opacity:0;" />
    <div class="sk-vignette"></div>

    <div class="sk-stage-layer">
      <div id="actorA" class="sk-actor" data-actor="lead-character" style="left:240px;bottom:56px;width:270px;height:360px;">
        <div id="shadowA" class="sk-contact-shadow" data-part="lead-shadow"></div>
        <div class="pose-stack">
          <img id="aSit" class="pose-frame" data-part="lead-sit" src="/assets/char-dad-sitting.png" alt="" style="opacity:1;" />
          <img id="aTalk" class="pose-frame" data-part="lead-talk" src="/assets/char-dad-talking.png" alt="" />
        </div>
      </div>

      <div id="actorB" class="sk-actor" data-actor="partner-character" style="left:700px;bottom:56px;width:225px;height:235px;">
        <div id="shadowB" class="sk-contact-shadow" data-part="partner-shadow"></div>
        <div class="pose-stack">
          <img id="bReach" class="pose-frame" data-part="kid-reach" src="/assets/char-daughter-reaching.png" alt="" style="opacity:1;" />
          <img id="bPress" class="pose-frame" data-part="kid-press" src="/assets/char-daughter-pressing.png" alt="" />
          <img id="bGiggle" class="pose-frame" data-part="kid-giggle" src="/assets/char-daughter-giggle.png" alt="" />
        </div>
      </div>
    </div>
  </div>

<script>
(function () {
  const S = window.StageKit;
  document.getElementById("stageKitBase").textContent = S.layeredStageCss({ accent: "#f59e0b" });
  let stage, actorA, shA, aSit, aTalk, actorB, shB, bReach, bPress, bGiggle;

  window.__init = async function () {
    await S.awaitStageImages(document);
    stage = document.getElementById("shotStage");
    actorA = document.getElementById("actorA"); shA = document.getElementById("shadowA");
    aSit = document.getElementById("aSit"); aTalk = document.getElementById("aTalk");
    actorB = document.getElementById("actorB"); shB = document.getElementById("shadowB");
    bReach = document.getElementById("bReach"); bPress = document.getElementById("bPress"); bGiggle = document.getElementById("bGiggle");
  };

  window.__seek = function (sec, prog, amp) {
    S.stepShotCut(stage, sec, [
      { id: "wide-establish", atSec: 0, scale: 1.0, x: 0, y: 0, bgId: "bgLayer" },
      { id: "cu-action", keyword: "press", fallbackProg: 0.35, scale: 1.32, x: -95, y: -35, originX: 62, originY: 70, bgId: "bgLayer" },
      { id: "cutaway-tree", keyword: "lights", fallbackProg: 0.68, scale: 1.15, x: -30, y: 0, bgId: "bgClose" },
    ], { bgIds: ["bgLayer", "bgClose"] });

    S.stepDisneyPose({
      actorEl: actorA, shadowEl: shA, sec, amp,
      poses: [
        { el: aSit, atSec: 0, name: "listen", dx: 0, dy: 0 },
        { el: aTalk, keyword: "press", fallbackProg: 0.35, name: "explain", dx: 18, dy: 0, tiltDeg: 1.5 },
      ],
    });
    S.stepDisneyPose({
      actorEl: actorB, shadowEl: shB, sec, amp, flipX: true,
      poses: [
        { el: bReach, atSec: 0, name: "curious", dx: 0, dy: 0 },
        { el: bPress, keyword: "press", fallbackProg: 0.35, name: "press-btn", dx: -24, dy: 0 },
        { el: bGiggle, keyword: "lights", fallbackProg: 0.68, name: "delight", dx: -16, dy: -4 },
      ],
    });
  };
})();
</script>
</body>
</html>
```

## Required Guardrails
- **Disney 12-Laws Anti-Spaz Standard:** Hold full-body acting poses 2.5–6s via `StageKit.stepDisneyPose`, animate walks at natural `~3 steps/sec` (`celFps: 3.0`), cap close-up zooms at `<= 1.38x`, avoid raw SVG clipart bursts/flames, and verify Goldilocks motion (`localizedCelMotionPct` `10%–48%`, `meanFrameDiff` `1.0–4.5`, `jitterRatio <= 0.55`).
- Keep `[data-actor]`, `[data-cel-state]`, `[data-shot-id]`, and `[data-part="*-shadow"]` attributes cleanly updated so `consistency-auditor`, `qa-sampler`, and `scooby-sniff-test` verify calm, purposeful acting.
- **Never** tie camera scale/translation or 8fps pose-flipping to raw voice envelope `amp`. Use smooth `stepDisneyPose` holds and `stepDisneyGlow` lighting washes instead.
- For the closing `cta` scene, keep the painted plate + waving character sprites and render `StageKit.outroStripHtml()` inside a `#ctaFooter` container with `StageKit.stepOutroStrip(...)`.

## Living Animation v2: Papercraft-First 2D Humans, Multi-Part Slicing & Mesh Weight Maps
- **Papercraft-First Law for 2D Humans:** Hinged 2D limbs on semi-realistic storybook humans read as uncanny even with clean edges. For any 2D animated human character, prefer an **intentional papercraft / cut-paper doll aesthetic** (visible crisp white cut-paper borders, tiny brass brads at joints, layered cardstock paper grain/shadows, deliberate stepped stop-motion cadence matching `art-papercut`), cast non-human articulated mascots/creatures, or use Colab `ltx2-i2v` for lifelike human acting.
- **Mandatory All-Joints Articulation Law (No Stiff Cardboard Character Cutouts):** **NEVER** render people, humans, birds, crustaceans, or moving characters as stiff whole-body single-PNG cutouts (`actor-*-pose.png`). Every character sprite representing something that moves **MUST** have all major joints articulated as separated RGBA `[data-bone]` parts (human full-body: `head`, `torso`, `left-upper-arm`, `left-forearm`, `right-upper-arm`, `right-forearm`, `left-thigh`, `left-shin`, `right-thigh`, `right-shin`; `data-anatomy="human"`), with **100% of declared `[data-bone]` elements actively rotating/pivoting** via `StageKit.createRig` + `StageKit.stepRig` (`0` frozen joints). Unarticulated human cutouts automatically fail `audit --strict` even when `lifeRules.enforce` is omitted.
- **Deprecated Slicers Removed (`rig-slicer.py`, `rig-band-slicer.py`):** Legacy loose-bbox connected-component cropping caused floating/detached limbs and boxy seams. Always use **WebGL2 Skeletal Mesh Skinning** (`scene-slicer.py` + `StageKit.createSkinnedActor`/`stepSkinnedActor` + `lib/rig-archetypes.js`) as the Standard 2D Pattern, OR `rig-chunk-slicer.py` + `rig-verify.py` when an explicit brass-brad cut-paper aesthetic is desired.
- **Preview Before You Render:** Spin up a 30-line Playwright preview (static server for `/assets/*` + `/vendor/*`, call `__init` then `__seek(t)` at 10/40/70/95%) and inspect the grid via `read_file` before the 10+ minute draft build — it catches z-order bugs (payload motes hidden behind heroes), flat shot cuts, and callout overflow in seconds.
- **Cloned Voice Needs Free GPU VRAM:** If a build reports `fallbacks: Voice clone HTTP 500`, check `http://<gpu>:8881/health` `vramFreeMb`; free idle Ollama models with the studio's own `local-video-client.js` `evictOllamaVram()` (same path `pipeline-runner.js` uses) and rebuild. `assembler.js` now discards cached fallback takes for `voice.mode: "cloned"` so the clone is retried automatically.
- Set `data-actor-kind="hero|ecosystem"`, `data-actor-role="spotlight|partner|listener|background"`, `data-anatomy="human|human-bust|fish|cephalopod|crustacean|colonial|bird|mammal|creature"`, and `data-depth-plane="bg-far|mid|fg|fg-frame"` on scene actors so `motion-engine.js` & `life-rules.js` verify anatomical Degrees of Freedom, separate parallax depth, and independent timing automatically.

## Living Animation v3: Separate Animation Planes & Independent Sprite Acting
- **True Parallax Planes (`StageKit.stepParallaxCamera`):** Split every multi-layer scene into independent depth containers (`bg-far ~0.20x`, `mid ~0.56x`, `fg/stage 1.00x`, `bubbles ~1.30x`, `fg-frame ~1.60x`) with `parallaxSpread >= 0.25`. Signature: `stepParallaxCamera(layers, sec, beats, { words: window.__WORDS__, durationSec })` (`layer.parallax` or `layer.rate`). Never slide background plates, heroes, and foreground framing inside one flat `#cameraStage` container (`vis-flat-camera-plane`).
- **Independent Sprite Tracks (`StageKit.createActorTrack` / `stepActorTrack`):** Assign each actor a distinct `phaseSeed`, species movement personality, travel path across the scene, calm beat pauses, and staggered reaction offsets — never drive multiple sprites from one shared sine-wave motor (`vis-unison-waving`).
- **Spotlight & Natural Stillness (`stepRig(..., { boneAmps })`):** Give active `spotlight` heroes full expressive motion; let non-human `listener` / `background` rigs plant their walking legs (`legs-left: 0, legs-right: 0`) and hold calmly still until their delayed reaction cue.
- **Permanent Playwright Smoke Test:** Run `node --test apps/video-studio/test/living-v3-smoke.test.js` whenever updating `stage-kit.js`, `motion-engine.js`, `life-rules.js`, or series generators.

## Universal Biome-Agnostic Homeostatic Life Engine (`rig-archetypes.js`)
- **Data-Driven Archetypes, Temperaments & Biomes (`apps/video-studio/lib/rig-archetypes.js`):** Reuse `RIG_ARCHETYPES` (`armored-insect`, `amphibian-hopper`, `raptor-bird`, `predator-quadruped`, `serpent-chain`, `crustacean`, `swimmer`), `TEMPERAMENTS` (`wired`, `heavy`, `stalker`, `calm`), and `BIOME_PRESETS` (`forest-floor`, `desert-canyon`, `arctic-tundra`, `cozy-indoor`, `volcanic-vent`, `underwater-reef`) across any biome (terrestrial, aerial, desert, arctic, indoor, volcanic, or aquatic).
- **Sloped Multi-Surface Maps (`scene-slicer.py`):** Declare named `surfaces` (e.g., `floor`, `log-perch`, `branch-high`) with sloped `floorCurve` polylines plus `biome`/`lighting` presets. `StageKit.placeOnStage` evaluates the local curve height, automatically tilts grounded actors along the slope (`evalSurfaceSlopeDeg`, clamped `[-14°, 14°]`), Y-sorts `zIndex`, and fades high-altitude `flier` shadows to `0`.
- **Uncoupled Range-Based Life (`StageKit.createLifeController` / `stepLifeController`):** Each actor gets a unique seed, irrational prime period multipliers, per-bone time offsets (`tOff`), 4 non-harmonic smooth value-noise octaves, asymmetric breathing, sparse micro-twitches, and `tanh` comfort-range feedback — outputting both `boneAngles` and `boneVelocities` for velocity-driven gooey drag in `stepSkinnedActor`.
- **Biome GLSL Lighting, Eyes, Gaits & Atmosphere:** Pass `lighting: BIOME_PRESETS[...]` into `stepSkinnedActor` for subtle rim (`0.013` UV offset), bounce light, ambient tint, and dappled canopy/caustic modulation. Wire `StageKit.stepEyeLife` (SVG overlay sized to `viewBox="0 0 <actor.width> <actor.height>"`), `StageKit.stepLocomotion`, and `StageKit.stepBiomeAtmosphere`.
- **Anti-Metronome Gate (`vis-metronome-sync`):** `motion-engine.js` computes linearly detrended Pearson correlation across `tel.lifeSignals` so opposite monotonic drift on short clips isn't misread as lockstep while true shared sine clocks fail (`>0.85` warn, `>0.94` fail). Verify changes with `node --test apps/video-studio/test/life-engine.test.js`.
- **Protagonist Micro-Story Engine (`story-agents.js` + `vis-aimless-character`):** Give EVERY creature (including background cast!) its own visible goal, motivation, `>= 2` purposeful intent beats, and live prop/actor interactions using `StageKit.createStoryAgent` / `stepStoryAgent`, live head+eye gaze tracking via `StageKit.aimHeadAt`, and interactive props (pickup/carry/drop/bend) via `StageKit.stepWorldProp`. Set `lifeRules.enforceCharacterArcs: true` so `vis-aimless-character` fails any character moving without purpose.
