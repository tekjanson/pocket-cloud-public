# Tank Comedy Night — Shared-Tank Aquarium Dad-Joke Series

**Series ID:** `aquarium-dad-jokes`  
**Humor Policy:** `cute-dad-jokes-only` (strictly wholesome, warm, groan-worthy ocean puns — zero snark, zero preachy tone, zero AI clichés)  
**Module:** `apps/video-studio/lib/aquarium-series.js`  
**Shared Asset Library:** `~/.cluster/data/video-studio/series/aquarium-dad-jokes/assets/`

## Concept & Standard Pattern

Every episode unites **all** Pocket Cloud sea creatures inside **one shared glowing reef aquarium tank**, performing short back-to-back dad-joke comedy sketches with smooth wavy WebGL2 `LivingMesh` animation, articulated multi-bone crustacean rigs, rising translucent glass-rim bubbles, and cartoon Foley (`bubbles`, `rimshot`, `giggle_chime`, `boing`, `tiptoe`, `hop`, `sparkle`).

### Canonical Cast Roster (All in the Same Tank)

| Creature | Anatomy | Animation Mode | Files |
|---|---|---|---|
| Clownfish | `fish` | WebGL2 `LivingMesh` (`swimWave`, `eyeRotateMask`, `fluidWarp`) | `char-clownfish.png` |
| Pacific Barreleye | `fish` | WebGL2 `LivingMesh` (`swimWave`, `eyeRotateMask`, `fluidWarp`) | `char-barreleye-glide.png` |
| Dumbo Octopus | `cephalopod` | WebGL2 `LivingMesh` (`wingFlap`, `tentacleWave`, `softBodyPulse`, `fluidWarp`) | `char-dumbo-float.png` |
| Yeti Crab | `crustacean` | 5-bone rig (`body`, `legs-left`, `legs-right`, `left-claw`, `right-claw`) | `crab-*.png`, `crab-rig.json` |
| Peacock Mantis Shrimp | `crustacean` | 6-bone rig (`body`, `tail`, `left-club`, `right-club`, `left-eye`, `right-eye`) | `mantis-*.png`, `mantis-rig.json` |
| Reef Crab | `crustacean` | 5-bone rig (`body`, `legs-left`, `legs-right`, `left-claw`, `right-claw`) | `reef-crab-*.png`, `reef-crab-rig.json` |
| Siphonophore | `colonial` | WebGL2 `LivingMesh` (`tentacleWave`, `softBodyPulse`, `fluidWarp`) | `char-siphonophore.png` |
| Vent Shrimp (×2) | `crustacean` (eco) | `StageKit.stepEcosystem` ambient buddies | `char-vent-shrimp.png` |

### Shared Tank Camera Plates (`>= 3` Distinct Plates)

All 4 plates depict different zones of the **exact same** cozy living-room reef tank (keeping continuity while passing `vis-scene-bg-monotony`):
- `wide`: `bg-tank-wide.jpg`
- `sandbar`: `bg-tank-sandbar-stage.jpg`
- `coral`: `bg-tank-coral-lounge.jpg`
- `glass`: `bg-tank-glass-corner.jpg`
- `fgFrame`: `fg-tank-kelp-coral.png` (outer-edge transparent swaying kelp & coral parallax frame)
- `thumbnail`: `thumb-hero.jpg` (strictly textless hero ensemble)

## 5-Layer Parallax & Independent Species Acting (Living Animation v3)

Never place all creatures on a single flat plane or drive them from one shared sine-wave clock:
- **5 Parallax Depth Layers (`StageKit.stepParallaxCamera`):**
  1. `#layerBgFar` (`0.20x` parallax) — oversized tank plate & caustic glow
  2. `#layerMidBack` (`0.56x` parallax) — atmospherically tinted listening cast, drifting `siphonophore`, and un-synced `vent-shrimp`
  3. `#layerStage` (`1.00x` parallax) — active `spotlight` comedian & `partner` straight-man
  4. `#layerBubbles` (`1.32x` parallax) — crisp rising glass-rim bubbles
  5. `#layerFgFrame` (`1.60x` parallax) — swaying `fg-tank-kelp-coral.png` framing the tank edges
- **Acting Turns & Natural Stillness (`StageKit.createActorTrack` / `stepActorTrack`):** Each creature uses its own `phaseSeed`, species movement personality, and staggered reaction beat — listeners stay calmly grounded/watching until their delayed reaction:
  - **Clownfish (`0.7`):** brisk dart to mark → crisp hover → punchline tilt/hop
  - **Pacific Barreleye (`2.3`):** deadpan-still float → delayed upward emerald eye-roll
  - **Dumbo Octopus (`4.1`):** slow dreamy diagonal glide → buoyant giggle bounce
  - **Yeti Crab (`1.4`):** walking legs move **only** while scuttling (`legsAmp: 0` when planted)
  - **Reef Crab (`3.1`):** sideways shuffle in `sandbar`, planted stillness elsewhere + delayed one-claw double-take
  - **Mantis Shrimp (`5.0`):** coiled watch with eye-tracking → fast *ba-dum-tss* club snap right after punchline

## One-Command Episode Production

```bash
# Check cast, asset readiness, joke bank count, and episode history
./scripts/clusterctl video series status

# Scaffold next episode with unused cute dad jokes & all shared-tank assets
./scripts/clusterctl video series create --ep 2 --render --quality draft

# Audit & finalize
./scripts/clusterctl video audit aquarium-dad-jokes-ep02 --strict --min-score 80
./scripts/clusterctl video packaging aquarium-dad-jokes-ep02 --strict
./scripts/clusterctl video render aquarium-dad-jokes-ep02 --quality final
```

**MCP (`cluster_video`):** `action: "series_status"` and `action: "series_create"`  
**HTTP API:** `GET /video-studio/api/series/aquarium`, `POST /video-studio/api/series/aquarium/episodes`

## Mandatory Quality Invariants

1. **All 3 crustaceans use real `[data-bone]` rigs** with 100% of declared joints moving (`staticBoneIds === []`) — never mesh-only for `crustacean` actors (`life-rules.js`).
2. **One unified `drop-shadow` on outer rig containers** (`.rig-actor` / `.actor-wrap`), never per-bone shadows.
3. **Caption & Outro Clearance (`9:16` `720x1280`):** Swimmers stay in `y: 175–490px`, floor rigs in `y: 545–810px`, punchline reaction pill high at `top: 84px`, `shorts-pop` captions at `marginVRatio: 0.24`, and `#ctaFooter` (`StageKit.outroStripHtml()`) at `bottom: 36px`.
4. **Word-Synced Punchlines & Comedy Foley:** `StageKit.stepShotCut` cuts from Wide Tank (`1.02x`) to Punchline Two-Shot (`1.20x`) on the punchline word timestamp alongside `cueImpulse` claw waves, `rimshot.wav`, and `bubbles.wav`.
5. **Cute Dad-Jokes-Only Gate:** `auditAquariumComedySketch()` blocks empty setups/punchlines, invalid cast/zones, snarky phrasing, and AI clichés.
6. **Closing Loop:** Every episode outro invites viewers to subscribe, comment their best sea dad joke or next slop idea, and shows + speaks your creator GitHub handle.
