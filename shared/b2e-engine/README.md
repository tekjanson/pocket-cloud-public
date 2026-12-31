# B2E Engine (`@pocket-cloud/b2e-engine`)

Version **1.1.0** (Public API **1.1**) — Zero-dependency **single source of truth** runtime powering **Blink the End**, **Pocket Cloud Video Studio**, and any downstream 2.5D/2.75D web, Android, or iOS game.

> **Scope Note:** Drive integration is strictly for optional **cold-storage JSON world/chunk snapshots** (elected-host-only writes, versioned revisions, local fallback). Drive skinning/content-pack overlays are intentionally excluded.

## What's Inside

- `runtime/height-scale.js` — Canonical real-world metric scale table (`1.65 m` baseline hero height).
- `runtime/sim-clock.js` — Deterministic fixed-timestep accumulator, Mulberry32 PRNG, 2.5D kinematic stepper, and WebRTC snapshot interpolation buffer.
- `runtime/waymark-auth.js` — First-class Waymark OAuth & session client (same-origin cookie, cross-origin web bridge, native `PocketWaymark` bridge) with ready-made Google Sheets signaling and Drive transport adapters.
- `runtime/drive-world-store.js` — Optional Drive-backed cold-storage JSON world/chunk snapshot store (elected-host-only writes, deterministic FNV-1a checksums, versioned revisions, conflict guard, unload keepalive, local fallback).
- `runtime/cel-player.js` — 12-frame cel-sheet renderer with 2.75D normal-mapped relighting and Canvas 2D fallback.
- `runtime/rig-motion-clips.js` — Species-aware `MotionSkeletonClip` pose sampler and clip selector.
- `runtime/rig-25d.js` — Articulated 2.5D gimbal/hinged rig renderer.
- `runtime/ecosystem-ai.js` — Knowledge Graph-driven ecosystem AI moods and steering rules.
- `runtime/hd2d-lighting.js` — Offscreen WebGL2 2.75D room normal/depth parallax, AO, and light bloom shader.
- `runtime/sprite-lighting.js` — WebGL2 sprite relighter, projected ground shadows, and Y-depth scale helper.
- `runtime/p2p-net.js` — Serverless WebRTC P2P co-op signaling (`room`, `sheet`, `local`, TURN fallback, `waymarkAuth` auto-adapter, uniform snapshot encode/decode).
- `runtime/vision-room.js` — Layered 2.75D Vision Room loader, nav-grid steering, doorway/platform rendering, and normal-map wiring.
- `harness/headless-harness.js` & `harness/run-regression.js` — Automated headless Node regression suite (determinism, co-op cluster/interpolation, Drive cold-storage store, runtime hygiene).

## Quickstart

### Node.js
```js
const b2e = require("./shared/b2e-engine");
console.log(b2e.getApiSurface());
console.log(b2e.checkCompatibility("^1.1.0"));

// Serve /b2e-engine/<file> with strict allowlist + X-B2E-Engine / X-B2E-API headers
if (p.startsWith("/b2e-engine/")) {
  return b2e.serveRuntimeFile(req, res, p.slice("/b2e-engine/".length));
}
```

### Browser (Canonical Load Order, No Bundler Required)
Generate tags programmatically with `./scripts/clusterctl b2e scripts` or `b2e.getScriptTags("./b2e-engine")`.

### Headless Regression & CLI
```bash
./scripts/clusterctl b2e info --json
./scripts/clusterctl b2e verify --json
node shared/b2e-engine/harness/run-regression.js --json
```

See [API.md](./API.md) for the full versioned public API contract and agent skill `.agents/skills/pocket-cloud-b2e-engine/SKILL.md` for AI developer workflows.

## License & Attribution

Engine code is MIT licensed. See [ATTRIBUTION.md](./ATTRIBUTION.md) for third-party CC0 and open-source asset credits.
