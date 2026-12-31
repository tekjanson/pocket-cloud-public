---
name: pocket-cloud-cel-factory
description: Repeatable 12-frame hand-painted Cel Sheet Factory (`shared/cel-sheet`, `clusterctl cel`). Turn a single seed portrait or VFX description into a QA-verified 12-frame sprite/VFX strip usable across Blink the End, Game Studio, and Video Studio's 12fps Cel / Arcade Slop Engine.
---

# Pocket Cloud 12-Frame Cel Sheet Factory

Use this pipeline whenever you need **authentic, crisp, hand-painted 12-frame sprite animation** (characters, enemies, flyers, quadrupeds, or painted VFX bursts) instead of sliding cutouts or procedural stick rigs.

## Architecture

- **Shared SDK:** `shared/cel-sheet/`
  - `cel-schema.js` — `CEL_TEMPLATES` (`hero-12`, `enemy-12`, `flyer-12`, `quadruped-12`, `vfx-burst-12`, `vfx-loop-12`), `STYLE_PACKS` (`boston-bastion-ink`, `arcade-cel-bold`, `paper-craft-cel`, `pixel-hi-bit`), `buildSheetPrompts(spec)`, `validateCelManifest(meta)`.
  - `compile-cel-sheet.py` — Pure Python 3 + Pillow compiler (`compile`, `reroll-patch`, `from-frames`). Blob-aware 3×2 slicing, border-sampled `#00FF00` cutout + 2px despill + `<18px` speck removal, optical stabilization (`anchorY=0.92` foot baseline + horizontal CoM alignment for grounded; global-sheet scale for VFX bursts), gentle seed luminance harmonization (`0.88..1.14`).
  - `verify-cel-sheet.py` — 5-check QA gate (`border-clip`, `seed-identity`, `scale-drift`, `foot-jitter`, `motion-contrast`).
  - `cel-player.js` — Zero-dep UMD Canvas 2D player (`createCelPlayer`, `sampleCelClip`, `drawCelFrame`, `drawCelEffect`).
- **CLI:** `./scripts/clusterctl cel <init|add-clip|set-clip|prompt|compile|reroll-patch|gpu-i2v|qa|export|list>` (`scripts/cel-factory.mjs`).
- **Storage:** `~/.cluster/data/cel-sheets/<id>/` (holds `seed.png`, `prompt-sheet-a.txt`, `prompt-sheet-b.txt`, `sheet-a.png`, `sheet-b.png`, optional `clips/<move>.png`, `<id>-cel12.png`, `<id>-cel12.json`, `<id>-cel12-qa.png`, `<id>-cel12-preview.webp`, `<id>-walk-preview.webp`, `<id>-run-preview.webp`, `<id>-cel12-qa.json`).

## Dynamic Per-Moveset Expansion (`schemaVersion: 2`, 2D Grid Atlas)

Give any individual move (`walk`, `run`, `idle`, `slash`, `blink`, `jump`, or custom) its own frame count, grid (`4×2`, `3×2`, `2×2`, etc.), and FPS without losing base frames:
```bash
./scripts/clusterctl cel add-clip hero-marcy walk --preset walk-8   # or run-8, walk-6, run-6, idle-4, slash-6, blink-4, jump-4
./scripts/clusterctl cel add-clip hero-marcy run  --preset run-8
# generate clips using prompt-clip-walk.txt / prompt-clip-run.txt, then:
./scripts/clusterctl cel set-clip hero-marcy walk --sheet path/to/walk.png
./scripts/clusterctl cel set-clip hero-marcy run  --sheet path/to/run.png
./scripts/clusterctl cel compile hero-marcy   # auto-switches to compile-pack, 224x224 8x4 atlas (<1 MB)
./scripts/clusterctl cel qa hero-marcy        # includes perClipMotion + halfCycleAlt check
./scripts/clusterctl cel export hero-marcy --to blink-breaker
```
Available `MOVESET_PRESETS`: `walk-8` (4×2, 12fps), `run-8` (4×2, 15fps), `walk-6` (3×2, 10fps), `run-6` (3×2, 13fps), `stalk-6` (3×2, 8fps cautious prowl), `idle-4` (2×2, 5fps), `slash-6` (3×2, 15fps), `blink-4` (2×2, 14fps), `jump-4` (2×2, 10fps), `howl-4` (2×2, 6fps rearing howl/victory), `closeup-react-4` (2×2, 6fps tight 3/4 facial reaction portraits), `clash-4` (2×2, 10fps paired two-character physical clash/grapple). Pass `--hd` on `cel init` / `cel compile` to build **512×512 HD no-quantize atlases** for crisp 1080p Video Studio rendering (default without `--hd` keeps compact `224/256px` atlases for Blink the End).

## Repeatable 6-Step Workflow

1. **Initialize Pack from Seed:**
   ```bash
   ./scripts/clusterctl cel init <id> \
     --label "Display Name" \
     --template hero-12 \
     --style boston-bastion-ink \
     --seed path/to/seed.png \
     --subject "concise character summary" \
     --traits "signature colors, silhouette, face, hair, clothing" \
     --weapon "held prop/weapon" \
     --guardrails "explicit NOs to prevent drift"
   ```
2. **Generate Sheet A (`3×2`, frames `0–5`):** Use `image-generator` (Nano Banana) with `prompt-sheet-a.txt` conditioned on `seed.png`. Save to `~/.cluster/data/cel-sheets/<id>/sheet-a.png`.
3. **Generate Sheet B (`3×2`, frames `6–11`):** Condition on BOTH `seed.png` AND `sheet-a.png` using `prompt-sheet-b.txt`. Save to `~/.cluster/data/cel-sheets/<id>/sheet-b.png`.
   - *Optional GPU Alternative:* `./scripts/clusterctl cel gpu-i2v <id> --prompt "..."` extracts 12 frames from an `ltx-i2v` clip via `ffmpeg`.
4. **Compile & QA Gate:**
   ```bash
   ./scripts/clusterctl cel compile <id>
   ./scripts/clusterctl cel qa <id>
   ```
5. **Mandatory Visual QA (`read_file`):** ALWAYS open `<id>-cel12-qa.png` with `read_file` to inspect the 4×3 checkerboard, red footline, cyan CoM ticks, and onion-skin stride overlay. If a single frame is ugly or off-model, patch ONLY that frame:
   ```bash
   ./scripts/clusterctl cel prompt <id> --frame <k> --note "specific fix"
   # generate single 1:1 #00FF00 replacement image, then:
   ./scripts/clusterctl cel reroll-patch <id> --frame <k> --image path/to/fix.png
   ```
6. **Export to Game or Video Studio:**
   ```bash
   ./scripts/clusterctl cel export <id> --to blink-breaker   # or video-studio | game-studio
   ```

## Real-Video Motion Calibration & Exact Contact Alignment

Calibrate any compiled 12-frame cel sheet against real-world animal/character footage so locomotion stride matches ground travel distance (zero treadmill foot-sliding) and interactions land pixel-exact on anatomical contact points (`nose`, `mouth`, `stingerTip`, `pincerTip`, `tailGrab`, `headTop`):

1. **Per-Frame Silhouette Landmarks (`compile-cel-sheet.py` + `cel-schema.js`):**
   - `compile`, `reroll-patch`, and `from-frames` automatically emit normalized `[u, v]` `landmarks` (`bodyLengthNorm`, `bodyHeightNorm`, `frontTip`, `rearTip`, `topTip`, `headCenter`, `footLeft`, `footRight`, `footSpanNorm`) on every non-empty frame of `*-cel12.json`.
   - `validateCelManifest()` validates optional `motionProfile` and per-frame `landmarks` inside `schemaVersion: 2`.
2. **Calibrate From a Real Reference Video (`apps/video-studio/scripts/train-cel-from-ref.mjs`):**
   ```bash
   node apps/video-studio/scripts/train-cel-from-ref.mjs \
     --cel-id <id> \
     --ref-id <motion-reference-id> \
     --species <mouse|quadruped|scorpion|arachnid> \
     [--overrides /path/to/overrides.json] \
     [--out-compare /path/to/output-dir]
   ```
   - Extracts species semantic landmark aliases (`nose`/`mouth`/`headTop` or `stingerTip`/`pincerTip`/`tailGrab`/`headTop`), writes `<id>-cel12-landmarks-qa.png` (visually verify with `read_file`!), computes `motionProfile` (`strideBodyLengths`, `moveBurstDuty`, `burstHz`, `cycleHz`, `bobBodyHeights`, `strikeDurSec`, `recoilDurSec`, `refBodyHeightPx`), and writes `ref-compare-<id>.{png,mp4}` when `--out-compare` is set.
   - If a curved scorpion tail is lower than raised front pincers in a pose, pass explicit normalized `landmarkOverrides` JSON (`{"8": {"stingerTip": [u, v]}}`).
3. **Runtime Stage Playback (`StageKit`):**
   - `StageKit.sampleRealMotionTrajectory(x0, x1, t, durSec, motionProfile)` — deterministic burst-and-pause trajectory driven by real-video `moveBurstDuty`/`burstHz`.
   - `StageKit.stepDistanceLockedCelActor(ctx, actor, t, opts)` — locks `walk`/`run`/`stalk` frame cycles to `cumDistPx / stridePx`, holds `idle` when paused (zero foot-sliding), softly normalizes vertical pose height against `refBodyHeightPx`, adds subtle volume-preserving squash/stretch + velocity lean + deterministic desert dust puffs, and records `footSlideRatio` (`life-rules.js` warns/fails `vis-cel-foot-sliding` if `>0.40`/`>0.75`).
   - `StageKit.stepPairedClashClip(ctx, clashSheet, ageSec, x, y, drawH, opts)` — cuts seamlessly into a 2-character physically intertwined clash painting (`clash-4`) and records `tel.interactions[iid]` (`paired-clash`).
   - `StageKit.stepCloseupReactPanel(ctx, actor, clipName, frameIdx, W, H, opts)` — cuts into a tight 3/4 close-up reaction portrait (`closeup-react-4`) with atmospheric glow and gentle push-in (fade smoothly over `~0.2s` to avoid single-frame luminance spikes).
   - `StageKit.getCelLandmarkWorld(actor, name, poseOpts)` & `StageKit.solveCelContact(attacker, attLm, target, tgtLm, opts)` — aligns paired landmarks, spawns VFX at `(contactX, contactY)`, and records real `StageKit` interactions + `contactErrorPx` (`vis-cel-contact-miss` warns if `>36px`).

## Video Studio 12fps Cel / Arcade Slop Engine

- `GET /api/cel-sheets` — Lists all compiled cel packs + QA status.
- `POST /api/cel-sheets/build-short` — Creates a 9:16 (`720×1280` logical → `1080×1920` output) or 16:9 (`1280×720`) 12fps cel storyboard (`apps/video-studio/lib/cel-slop-engine.js`) with soft radial contact shadows at `0.63×H`, `StageKit.sampleRealMotionTrajectory`, `stepDistanceLockedCelActor`, `solveCelContact`, `stepPairedClashClip`, `stepCloseupReactPanel`, `spawnCelFx`, burned-in `shorts-pop` captions (zero 9:16 promo outro), and cel-aware 12fps smoothness thresholds in `consistency-auditor.js`.
- **Daily Standard:** `cel-2d` (`--hd` `512×512`) is the default daily Short & Hub engine in `daily-pipeline.js`. Use `node apps/video-studio/scripts/omni-ref-director.mjs` (`--generate` for 1 budget-capped Omni study clip or `--ref-id <id>` free offline) to extract `cameraProfile`, `interactionProfile`, and `omni-ref-poses.png` before generating paired `clash-4` sheets.

## $0 Premade Animation Importers (3D GLB Toon-Bake & 2D Sprite Packs)

- **3D Rigged `.glb` → HD Toon-Cel Atlas (`shared/cel-sheet/bake-glb-cel.mjs`):**
  ```bash
  ./scripts/clusterctl cel bake-glb <id> --glb path/to/model.glb --label "Name" --hd --frames-per-clip 6 --family quadruped --license "CC0"
  ```
  Uses vendored Three.js + headless Chromium (`MeshLambertMaterial` flat shading + stepped cel posterize + 3px `#14121d` alpha-silhouette ink outline + locked footline + projected 3D skeleton `boneLandmarks`). Works out of the box with Khronos `glTF-Sample-Assets`, Quaternius CC0 packs, and Mixamo rigs (`$0`, zero AI flicker).
- **Premade 2D Sprite Strip / Folder Importer (`shared/cel-sheet/import-pack-cel.py`):**
  ```bash
  ./scripts/clusterctl cel import-pack <id> --dir path/to/pack --hd --fps 15 --loop false --anchor bottom --outline-px 2 --family vfx --license "CC0"
  ```
  Normalizes Kenney, itch.io, CraftPix, and OpenGameArt sequences (`--dir`, `--strip --cols C --rows R`, or `--frames`) into canonical `schemaVersion: 2` atlases with silhouette `landmarks`, QA sheet, and animated WebP preview.
- **Budget-Capped Omni Choreography Batch (`apps/video-studio/scripts/omni-director-batch.mjs`):** Resumable multi-worker runner over the 55-study weird-nature + Blink combat roster; saves `director-profile.json`, `omni-ref-poses.png`, and `omni-director-ref.mp4` into `~/.cluster/data/video-studio/omni-director-library/` while strictly enforcing `.veo-usage.json`'s monthly cap.

## Animation Stack Knowledge Graph (`shared/cel-sheet/animation-ontology.js`)

- Models **12 biomechanical families** (`animation_family`), **50+ canonical moveset archetypes** (`moveset_archetype`), **cel packs** (`animation_pack`), **real/Omni motion refs** (`motion_reference`), and **BVH skeleton clips** (`motion_clip`).
- Wires directed choreography grammar & cross-asset relationships: `BELONGS_TO_FAMILY`, `USES_MOVESET`, `DIRECTS_MOVESET`, `CALIBRATED_BY`, `RETARGETS_TO`, `TRANSITIONS_TO`, `PAIRS_WITH`, `COUNTERS_MOVESET`.
- Ingested into the main Knowledge Graph via built-in collector `animation-stack` (`./scripts/clusterctl graph sync`), summarized in Doc `02` of Gemini Context Sync, and served live by Video Studio at **`GET /api/animation-graph`**.
