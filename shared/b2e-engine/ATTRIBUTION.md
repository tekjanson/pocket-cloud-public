# B2E Engine & Blink the End — Third-Party Attribution

This project builds on generous open-source libraries and public-domain (CC0) art assets. No private credentials, personal data, or restricted commercial assets are bundled in the public engine.

## Third-Party Assets (CC0 1.0 Universal — Public Domain)

| Asset / Pack | Creator | License | Usage | Source |
|---|---|---|---|---|
| **Explosion Pack** | Kenney | CC0 1.0 | Normalized into `fx-explosion` / cel VFX strips | https://kenney.nl/assets/explosion-pack |
| **Smoke Particles** | Kenney | CC0 1.0 | Normalized into `fx-smoke` / cel VFX strips | https://kenney.nl/assets/smoke-particles |
| **3D Animal & Character Packs** | Quaternius | CC0 1.0 | Source rigged `.glb` meshes baked to 12-frame cel sheets via `bake-glb-cel.mjs` | https://quaternius.com/ (via `trebeljahr/quaternius-showcase`) |
| **Fox Sample Model** | Khronos Group contributors | CC0 1.0 | Reference quadruped glTF asset used in baking and motion benchmarks | https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/Fox |

## Build-Time Tooling & Runtime Libraries

| Library | Maintainer | License | Usage | Source |
|---|---|---|---|---|
| **Three.js** | Mr.doob & contributors | MIT License | Build-time headless GLB-to-cel frame baking only (zero runtime dependency) | https://threejs.org/ |
| **Pocket Cloud Cel Sheet & Paper Motion SDK** | SwiftIrons / Pocket Cloud | MIT License | Schema v2 cel sheets, animation ontology, ecology graph, and paper-motion helpers | https://github.com/pocket-cloud/android-server-cluster-setup |

## Original / Project-Generated Assets

- Story, characters, dialogue, world design (*The End of Us* / *Blink the End*): SwiftIrons.
- Procedural SFX, Web Audio synthesis, custom WebGL2 shaders, and 2.75D Vision Room lighting: B2E Engine (MIT).
- Original raster plates, cel sheets, and backgrounds generated via internal tooling are tracked in `apps/blink-breaker/art-ledger.json` and `apps/blink-breaker/assets-manifest.json`.
