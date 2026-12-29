# Blink the End — Canonical Art, Grounding & 2.5D Animation Rules

Applies to all assets, renderers, shaders, UI modals, and tests in `apps/blink-breaker/`.

---

## 1. Grounded Boston × *Bastion*-Craft Visual Bible
- **Brushwork & Palette:** Hand-painted 2.5D gouache and watercolor brushwork inspired by *Bastion*'s craft — muted New England materials (rain-washed brick, granite, salt-rusted steel, aged marble, cedar wood, Atlantic fog). Warm amber practical lighting (streetlamps, Forge brazier, M-09 "Moth" belly ring, conservatory morning sun) contrasts against cool slate-teal shadows.
- **Ink & Rim Law:** Crisp dark warm-ink silhouettes (`#1c1614`–`#18202c`) with subtle directional biome rim highlights and grounded soft contact shadows. Do NOT default to bright white cream sticker outlines (`paperRimEnabled = false` by default; toggleable in Pause).
- **100% Grounded Canon Architecture (`THE-END-OF-US.md`):**
  - ZERO floating fantasy sky-islands.
  - ZERO magical tiles popping up out of thin air.
  - Every elevated platform, catwalk, or mezzanine MUST render physical structural supports (steel I-beam struts, concrete piers, stone arches, or industrial suspension cables descending into architectural depth — flooded shafts, deep turbine caverns, or foggy courtyard canyons).
  - The Boston skyline/harbor horizon is visible STRICTLY through architectural windows, shattered curtain-walls, bridge railings, and the Floor 10 glass conservatory dome — rising naturally in altitude from Floor 1 to Floor 10.
- **Perspective:** Consistent ~35-degree 2.5D oblique top-down camera angle across floors, walls, platforms, props, and character footings.

## 2. Figure-Ground Readability & Human Restraint Budget
- **Floor Contrast Ceiling:** Walkable biome floor tiles (`512×512` seamless) MUST pass the Figure-Ground Contrast Gate in `scripts/blink-art-compiler.py`:
  - Mean luminance strictly within `34–86` (0–255 scale) — quiet, low-contrast matte brushwork so characters, oil leaks, and combat telegraphs pop naturally without loud neon outlines.
  - Low Sobel high-frequency edge density so busy hex/conduit patterns never fight gameplay silhouettes.
- **Zero Programmer-Art Placeholders:** Never draw flat red `"TNT"` squares, empty neon circles for Shop/Forge/Heal/Shrine/Treasure rooms, pink-`X` vector pillars, or permanent `"SOUTH DECK"` / `"SKY DECK"` / `"JUMP"` floating text labels. Use painted centerpieces and quiet proximity-only prompts.
- **Human Restraint Budget:** Maximum **1–2** non-blocking perimeter environmental storytelling vignettes per combat room (e.g., dead curb-bot in goldenrod, flickering `LOCAL 412 — DELAYED` sign, silent welding arm, train picture-book vitrine, or cedar tomato planter). Keep central combat lanes clean, unobstructed, and calm.

## 3. 2.5D Articulated Rig & Animation Rules
- **Canonical Blueprints:** Characters, Moth, Steward AI, and articulated enemies use `apps/video-studio/lib/articulation-engine.js` blueprints (`hero_humanoid_25d`, `mech_turret_flyer`, `steward_gimbal`, `biped`, `hexapod`, `quadruped`, `raptor`), sliced & verified via `scripts/blink-art-compiler.py`.
- **Pin-Lock & Integrity:** Every compiled rig MUST pass `rig-verify.py` (≥ 80% opaque coverage around every joint pin disk across extreme poses, zero detached floating islands).
- **Single-Atlas Runtime Pack:** Each rig packs into one `<id>-parts.png` atlas + `<id>-rig.json` for fast single-fetch rendering on Web, iOS WKWebView, Android, and Retroid Pocket 2+.
- **Zero Double-Weapon Rule:** Weapons attach strictly to the near-arm `hand-weapon` socket bone. Never draw a conflicting floating vector weapon over a painted sprite holding a weapon.
- **AI-State-Driven Enemy Acting:** Enemy limbs, posture, and effects MUST respond to actual AI state (`patrol/chase`, `windupT` coil-back telegraph, `flyState` dive/dash, `hitFlash` recoil, and `execReady` hunched weeping rust-red hydraulic oil + sparking copper seam per Ch. 15 & 21). Never loop blind `Math.floor(t * 6) % 4` cycles across attack poses.
- **Canon Characters:**
  - **Marcy:** olive parka, flowing 3-bone spring blue scarf, pocketknife / pack-iron.
  - **Arthur:** faded blue utility jumpsuit, orange lineman vest, heavy pipe wrench.
  - **Lexi:** weathered brown coat, flowing purple scarf, Fourth Street iron wrench.
  - **Dr. Miller:** weathered coat/flannel, spectacles, brass arc-conduit gauntlets.
  - **M-09 "Moth" (F4+):** chipped grey sphere shell, slightly bent left carbon rotor causing subtle tilt, warm firefly-amber belly light.
  - **The Steward AI (F10):** matte-white & weathered brass gimbal monolith with pulsing pale-gold optic rings (`SNARES` / `AEGIS` / `OVERRIDE`), dimming to porch-bulb amber on defeat (NO Iron Man armor).

## 4. Combat-Safe UI & Platform Safety Invariants
- **Combat-Safe UI:** While `!rm.cleared` (enemies alive), never pop blocking reward/loot/upgrade/cutscene modals; queue them in `g.pendingRewards[]` and flush cleanly on room clear.
- **Hit-Confirmed Combo Only:** Blade combo pips advance ONLY when a swing connects with an enemy, boss, logic core, or crate — whiffs never increment combo.
- **WebView-74 Safety:** Zero optional chaining (`?.`) or nullish coalescing (`??`) in `apps/blink-breaker/public/**/*.js`.
- **Module Hygiene:** Every file in `apps/blink-breaker/public/{js,engine,css}/` stays `<= 650 lines`.
- **Asset Provenance:** Every file under `apps/blink-breaker/public/assets/` must be registered in `apps/blink-breaker/assets-manifest.json` with valid `sha256`, unique 64-bit `pHash` (Hamming > 1), provenance prompt, `usedBy[]`, and optional `loreChapter`/`loopNode` tags. Pass `node scripts/asset-graph-audit.js`.
