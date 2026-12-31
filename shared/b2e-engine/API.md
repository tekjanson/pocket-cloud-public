# B2E Engine Public API Reference (`v1.1.0` / API `1.1`)

Zero-dependency, WebView 74 (ES5) safe runtime for 2.5D/2.75D web, Android, and iOS games.

> **Excluded by design:** B2E Engine does **not** include Google Drive skinning, theme, or content-pack overlays. Drive is strictly optional cold-storage JSON world/chunk snapshot persistence.

---

## 1. Node Package Surface (`require("./shared/b2e-engine")`)

| Export | Type | Purpose |
|---|---|---|
| `ENGINE_NAME` | `string` | `"B2E Engine"` |
| `ENGINE_VERSION` | `string` | Semver package version (`"1.1.0"`) |
| `API_VERSION` | `string` | Minor-level API contract (`"1.1"`) |
| `API_MAJOR` | `number` | Breaking-change major (`1`) |
| `CAPABILITIES` | `string[]` | Frozen list of 14 supported capabilities |
| `RUNTIME_FILES` | `string[]` | Ordered list of 12 browser runtime scripts |
| `simClock` | `object` | `runtime/sim-clock.js` (`B2eSimClock`) |
| `waymarkAuth` | `object` | `runtime/waymark-auth.js` (`B2eWaymarkAuth`) |
| `driveWorldStore` | `object` | `runtime/drive-world-store.js` (`B2eDriveWorldStore`) |
| `p2pNet` | `object` | `runtime/p2p-net.js` (`B2eP2pNet`) |
| `heightScale` | `object` | `runtime/height-scale.js` (`BlinkHeightScale`) |
| `celPlayer` | `object` | `runtime/cel-player.js` (`PocketCelPlayer`) |
| `celSheet` | lazy getter | `shared/cel-sheet` SDK |
| `paperMotion` | lazy getter | `shared/paper-motion` SDK |
| `harness` | lazy getter | `harness/headless-harness.js` |
| `getApiSurface()` | function | Returns structured API version, capabilities, modules, and doc paths |
| `getScriptTags(basePath)` | function | Returns ordered `<script src="..."></script>` HTML lines |
| `checkCompatibility(req)` | function | Checks semver compatibility (`^1.x`, `~1.x`, `>=1.0.0`, exact major) |
| `listRuntimeModules()` | function | Lists module paths, URLs, existence, and byte sizes |
| `serveRuntimeFile(req, res, file, opts)` | function | Allowlisted static HTTP handler setting `X-B2E-Engine` and `X-B2E-API` |

---

## 2. Deterministic Simulation & Snapshot Interpolation (`B2eSimClock`)

- `createRng(seed)` — Mulberry32 deterministic PRNG (`next`, `nextInt`, `nextRange`, `getState`, `setState`).
- `quantize(val, scale = 1000)` — Deterministic float quantization.
- `createFixedClock({ fixedDt, maxFrameDt, maxSubSteps, snapLow, snapHigh })` — Fixed-timestep accumulator (`advance(rawDt, stepFn)`, `stepTicks(n, stepFn)`, `getSnapshot()`, `restoreSnapshot()`, `reset()`).
- `stepBody25d(body, input, dt, cfg)` — Pure quantized 2.5D kinematic step with accel, damping, gravity, jump impulse, and optional `bounds`.
- `createSnapshotBuffer({ interpDelayMs, maxBufferSize, maxExtrapolateMs, snapThreshold, numericFields })`:
  - `push({ tick, serverTimeMs, recvTimeMs, entities })` — Monotonic dedupe & out-of-order tracking.
  - `sample(renderTimeMs)` — Returns `{ mode: "hold" | "interpolate" | "extrapolate", entities, alpha, ... }` with teleport snapping above `snapThreshold`.
  - `getStats()` / `clear()`.

---

## 3. First-Class Waymark Auth (`B2eWaymarkAuth`)

Supports all three Pocket Cloud / Waymark auth surfaces transparently:
1. Same-origin cookie refresh (`POST /waymark/auth/refresh`, `credentials: "include"`).
2. Cross-origin web bridge (`<origin>/waymark/auth/bridge` + `#waymark_blob=...` + `POST /waymark/auth/mobile-refresh` blob rotation).
3. Native iOS/Android bridge (`window.PocketWaymark.startLogin/getBlob/setBlob/clearBlob/refreshBlob`).

```js
const auth = B2eWaymarkAuth.createAuthClient({
  origin: "https://waymark.example.com",
  blobStorageKey: "mygame.waymarkBlob.v1",
  defaultReturnPath: "/mygame/",
});
await auth.init();

// Plug directly into P2P Sheets signaling:
const session = B2eP2pNet.createSession({
  mode: "sheet",
  roomId: sheetId,
  waymarkAuth: auth,
  onPacket(from, type, payload) { /* ... */ },
});

// Plug directly into Drive cold-storage world snapshots:
const worldStore = B2eDriveWorldStore.createWorldStore({
  worldId: "boston-run-42",
  auth: auth.createDriveTransport(),
  isHost: () => session.isHost(),
  getPeerId: () => session.getPeerId(),
});
```

Key methods: `init()`, `login()`, `startLogin()`, `logout()`, `ensureToken({ forceRefresh })`, `getCachedToken()`, `invalidateToken()`, `getStatus()`, `onChange(fn)`, `fetchAuthorized(url, init)` (auto 401 retry), `createSheetSignalAdapter()`, `createCoopSheet(title)`, `createDriveTransport()`.

---

## 4. Drive Cold-Storage World/Chunk Snapshots (`B2eDriveWorldStore`)

- **Elected-host-only writes:** When `isHost()` returns `false`, `saveChunk()` / `saveOnUnload()` immediately return `{ ok: false, skipped: true, reason: "not-host" }` without touching Drive.
- **Versioned envelopes:** `{ schemaVersion: 1, engineVersion, worldId, chunkId, revision, parentRevision, savedAt, savedByPeerId, reason, checksum, state }`.
- **Conflict guard:** Passing `{ expectedRevision }` rejects stale writes with `{ ok: false, conflict: true, reason: "revision-conflict" }`.
- **Deduplication:** Identical canonical checksum skips redundant uploads (`{ ok: true, unchanged: true }`).
- **Offline/unauthenticated fallback:** Writes persist locally first and mark `dirtyLocal: true` when Drive is unreachable or signed out.
- **Unload lifecycle:** `attachLifecycleHooks({ getDirtyChunks })` checkpoints on `pagehide` and `visibilitychange` (`hidden`) using synchronous local save + best-effort `keepalive: true` Drive PATCH with `getCachedToken()`.
- **Integrity & rollback:** `loadChunk(chunkId, { revision, localOnly })` verifies FNV-1a checksums; `listRevisions(chunkId)` and `rollbackChunk(chunkId, rev)` manage history.

---

## 5. P2P Co-op Signaling (`B2eP2pNet`)

- Modes: `"room"` (1s poll), `"sheet"` (5s poll via Column T `T2:T41`, supports `opts.waymarkAuth`), `"local"` (`BroadcastChannel`).
- Deterministic host election (`electHost(localPeerId, connectedIds)`), TURN relay fallback, AES-GCM encrypted signaling handshakes.
- Uniform snapshot helpers: `encodeSnapshot(tick, entities, meta)` and `decodeSnapshot(payload)`.

---

## 6. Headless Regression Harness (`shared/b2e-engine/harness`)

```bash
node shared/b2e-engine/harness/run-regression.js --json
./scripts/clusterctl b2e verify --json
```

Exports: `createSandbox`, `createMemoryStorage`, `createBroadcastHub`, `createMockCanvas2d`, `runDeterministicCheck`, `simulateCoopCluster`, `runDriveStoreScenario`, `runHygieneAudit`, `runAllRegressionSuites`.

---

## 7. Semver Policy

- **Patch (`1.1.x`):** Bug fixes, internal tuning, non-breaking doc/harness updates.
- **Minor (`1.x.0`):** New runtime modules, additive options, new helpers (`API_VERSION` advances).
- **Major (`x.0.0`):** Breaking contract changes (`API_MAJOR` advances).

Runtime files serve `X-B2E-Engine` and `X-B2E-API` headers on every HTTP response.
