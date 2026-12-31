---
name: pocket-cloud-b2e-engine
description: Build, extend, verify, and integrate games with the decoupled B2E Engine (`shared/b2e-engine`, `./scripts/clusterctl b2e`). Covers the versioned public API (`v1.1.0` / API `1.1`), deterministic fixed-timestep simulation & WebRTC snapshot interpolation (`B2eSimClock`), first-class Waymark auth (`B2eWaymarkAuth`), optional Drive cold-storage JSON world/chunk snapshots (`B2eDriveWorldStore`), serverless P2P co-op (`B2eP2pNet`), 2.5D/2.75D cel/Vision Room rendering, headless regression harness, MCP tools, and Knowledge Graph discovery.
---

# Pocket Cloud B2E Engine (`@pocket-cloud/b2e-engine`)

Use this skill whenever building, modifying, debugging, or integrating games or Video Studio stages on top of the **B2E Engine**.

> **Explicit Scope Guard:** Drive integration in B2E Engine is **strictly** for optional **cold-storage JSON world/chunk snapshot persistence** (elected-host-only writes, versioned revisions, local fallback). Do **NOT** build or add Google Drive skinning, theme, or content-pack overlays.

## 1. Discovery First (MCP Tools, CLI & Knowledge Graph)

Before changing engine code or building a game integration, inspect live context through the Knowledge Graph and CLI:

- **Knowledge Graph MCP (`cluster_graph`):**
  - `cluster_graph(action: "query", term: "b2e-engine")`
  - `cluster_graph(action: "neighbors", nodeId: "shared_lib:b2e-engine")`
  - `cluster_graph(action: "impact", nodeId: "shared_lib:b2e-engine")` *(shows downstream apps affected by engine edits)*
  - `cluster_graph(action: "run", actionId: "b2e.info")` *(cached action)*
  - `cluster_graph(action: "sync")` *(run after shipping engine or app changes)*
- **Waymark MCP (`waymark`):** Use `waymark_list_files`, `waymark_get_sheet`, `waymark_add_entry`, or `waymark_update_entry` when inspecting or updating co-op rooms, bug boards, or roadmap sheets linked to a B2E game.
- **Cluster Apps MCP (`cluster_apps`):** Inspect or deploy host apps consuming B2E (`blink-breaker`, `video-studio`).
- **CLI Commands:**
  ```bash
  ./scripts/clusterctl b2e info --json        # API version, capabilities, modules, doc paths
  ./scripts/clusterctl b2e modules --json     # Ordered runtime module manifest
  ./scripts/clusterctl b2e scripts            # Canonical <script> tags in load order
  ./scripts/clusterctl b2e verify --json      # Automated headless regression harness
  ./scripts/clusterctl cel list               # Companion 12-frame cel sheet packs
  make test && make gates                     # Full repo tests + cbg/dbg/drift/sbg --strict
  ```

## 2. Versioned Public API (`v1.1.0` / API `1.1`)

Full reference: `shared/b2e-engine/API.md`.

```js
const b2e = require("./shared/b2e-engine");
b2e.getApiSurface();                // { name, version, apiVersion, apiMajor, capabilities, runtimeModules, docs }
b2e.checkCompatibility("^1.1.0");   // { ok, required, actual, reason }
b2e.getScriptTags("./b2e-engine");  // Ordered HTML <script> tags
b2e.serveRuntimeFile(req, res, file); // Allowlisted HTTP handler (+ X-B2E-Engine & X-B2E-API headers)
```

Canonical browser load order (`b2e.RUNTIME_FILES`):
1. `height-scale.js` (`BlinkHeightScale`)
2. `sim-clock.js` (`B2eSimClock`)
3. `waymark-auth.js` (`B2eWaymarkAuth`)
4. `drive-world-store.js` (`B2eDriveWorldStore`)
5. `cel-player.js` (`PocketCelPlayer`)
6. `rig-motion-clips.js` (`BlinkClient.createRigMotionClips`)
7. `rig-25d.js` (`BlinkClient.attachRig25d`)
8. `ecosystem-ai.js` (`BlinkClient.EcosystemAi`)
9. `hd2d-lighting.js` (`BlinkClient.attachAbHd2dLighting`)
10. `sprite-lighting.js` (`BlinkSpriteLighting`)
11. `p2p-net.js` (`B2eP2pNet`)
12. `vision-room.js` (`BlinkClient.attachAbVisionRoom`)

## 3. Core Recipes

### A. Deterministic Fixed-Timestep Loop + Snapshot Interpolation
```js
var rng = B2eSimClock.createRng(4242);
var clock = B2eSimClock.createFixedClock({ fixedDt: 1 / 60, maxSubSteps: 4 });
var snaps = B2eSimClock.createSnapshotBuffer({ interpDelayMs: 90, snapThreshold: 220 });

// In animation frame:
var frame = clock.advance(rawDt, function (dt, tick, simTime) {
  player = B2eSimClock.stepBody25d(player, input, dt, { bounds: roomBounds });
});
var remote = snaps.sample(Date.now()); // mode: "hold" | "interpolate" | "extrapolate"
```

### B. First-Class Waymark Auth + Sheets P2P Signaling
```js
var auth = B2eWaymarkAuth.createAuthClient({
  origin: "https://waymark.example.com",
  blobStorageKey: "mygame.waymarkBlob.v1",
  defaultReturnPath: "/mygame/",
});
await auth.init();

var session = B2eP2pNet.createSession({
  mode: "sheet",
  roomId: sheetId,
  waymarkAuth: auth, // automatically attaches auth.createSheetSignalAdapter()
  onPacket: function (from, type, payload) {
    if (type === B2eP2pNet.MSG.WORLD_SNAP) snaps.push(B2eP2pNet.decodeSnapshot(payload));
  },
});
```
Supports all three auth surfaces transparently: same-origin Waymark cookies, cross-origin `#waymark_blob` + `/waymark/auth/mobile-refresh` rotation, and native iOS/Android `window.PocketWaymark.refreshBlob()`.

### C. Optional Drive Cold-Storage World/Chunk Snapshots (Elected-Host-Only)
```js
var store = B2eDriveWorldStore.createWorldStore({
  worldId: "my-world-1",
  auth: auth.createDriveTransport(),
  isHost: function () { return session.isHost(); },
  getPeerId: function () { return session.getPeerId(); },
});
var detach = store.attachLifecycleHooks({ getDirtyChunks: getDirtyChunks });
await store.saveChunk("zone-0", chunkState, { expectedRevision: lastRev });
```
- Non-host peers immediately return `{ ok: false, skipped: true, reason: "not-host" }`.
- Writes persist locally first with FNV-1a checksums and fall back cleanly (`source: "local-fallback"`, `dirtyLocal: true`) when offline or signed out.
- Use `listRevisions(chunkId)` and `rollbackChunk(chunkId, rev)` for safe recovery.

### D. Automated Headless Regression Harness
```bash
node shared/b2e-engine/harness/run-regression.js --json
```
Covers fixed-timestep determinism across varied frame rates, 6-peer signaling/host-election/failover + snapshot interpolation/snap, Drive store host guard/revisions/conflicts/offline fallback/rollback, and runtime ES5/WebView 74/synthetic hygiene.

## 4. Non-Negotiable Hygiene & Release Rules

- **WebView 74 ES5 safety:** In `shared/b2e-engine/runtime/*.js` (and Blink co-op/auth scripts), never use `?.`, `??`, `roundRect(`, or bare `navigator.clipboard.writeText(`. Avoid `const`/`let`/arrow functions inside `shared/b2e-engine/runtime/*.js`.
- **Line budget:** Every runtime module MUST stay **<= 650 lines**.
- **Drift synthetic coverage:** Every `.js` file under `shared/b2e-engine/` (except `index.js` and `test/*.test.js`) MUST carry a valid companion `<file>.js.synthetic` workflow file so `make gates` (`drift --strict`) passes.
- **No `innerHTML` in auth modules:** Keep `waymark-auth.js` DOM-free / XSS-safe.
- **Blink the End multi-target release:** Whenever releasing changes to `apps/blink-breaker` (including synced `public/b2e-engine/*.js`), run `./scripts/deploy-blink-everywhere.sh` so the cluster, standalone repo, website mirror, and Play build stay in sync.
- **Keep the Knowledge Graph fresh:** Run `./scripts/clusterctl graph sync` after changing `shared/b2e-engine/` or adding new B2E consumers.
