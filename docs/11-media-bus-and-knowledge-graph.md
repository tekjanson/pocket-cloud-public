# 11 — MQTT Event Bus, Media Core, Systems Knowledge Graph & AGY Integration

Pocket Cloud unifies cluster apps, media playback, smart-home telemetry, and AI agent operations around three zero-dependency CommonJS libraries under [`shared/`](../shared/), backed by a **27-tool MCP server** and **Antigravity Workspace Skills**.

---

## 1. Unified MQTT Event Bus (`shared/event-bus/`)

Every catalog app listing `"sharedLibs": ["event-bus"]` in `apps/catalog.json` automatically receives `shared/event-bus` bundled into `lib/_shared/event-bus` during deployment.

- **Topic Hierarchy (`pocketcloud/v1/...`)**:
  - `pocketcloud/v1/presence/apps/<app>/<instance>` (retained JSON health & capabilities)
  - `pocketcloud/v1/events/<domain>/<app>/<eventType>` (normalized envelope `{ v: 1, id, ts, app, domain, type, actor, entityId, summary, data }`)
  - `pocketcloud/v1/media/targets/<targetId>` & `pocketcloud/v1/media/sessions/<sessionId>`
  - `pocketcloud/v1/media/progress/<mediaId>` (retained durable resume state)
  - `pocketcloud/v1/cmd/media/<scope>/<action>` (remote transport & handoff commands)
- **Auto-Discovery**: `broker-discovery.js` resolves the active `mosquitto` singleton from the local `cluster-agent` before falling back to configured LAN (`MQTT_HOST` / `site-config.json`) and Tailscale endpoints.

---

## 2. Source-Agnostic Media Core (`shared/media-core/`) & Disc Caster

- **Canonical Media Identities**: Deterministic SHA-256 `containerId` + `mediaId` (optical disc metadata/titles or file attributes) so DVD/CD/library files share one resume database (`progress-store.js`).
- **Seamless Target Handoff**: `media-coordinator.js` tracks live playback positions across **Kodi** (`media-box-1` downstairs, `media-box-2` upstairs), **Desktop VLC** (`mac-host-1`), **Android `ClusterBridge` v1.1.8+**, and **Browser Web Players** — allowing instant `switch_target` handoffs between rooms without losing timestamps.
- **`apps/disc-caster`**: Pinned to `mac-host-1:8095` (`/disc-caster`, configurable via `inventory/apps.local.json`), integrates `SuperDrive` DVD/CD transcoding + HLS with `media-core` + MQTT progress sync.
- **Control**: Via MCP tool `cluster_media` or `./scripts/clusterctl media`.

---

## 3. Systems Knowledge Graph & Cached Agentic Actions (`shared/knowledge-graph/`)

Instead of rediscovering hosts, singletons, apps, rooms, Zigbee devices, and media targets on every AI prompt, Pocket Cloud builds a persisted dependency graph (`.cluster/knowledge-graph.json`) synced from:
1. Local repo sources (`inventory/nodes.json`, `apps/catalog.json`, `apps/home-hub/lib/house-model.js`)
2. Live cluster telemetry (`GET /api/cluster/overview`) — detects live singleton failovers and Docker containers
3. Live `home-hub` overview — live Zigbee2MQTT devices, locks, cameras, and critical plug guards
4. Live `disc-caster` state — inserted discs, sessions, and reachable playback targets
5. Live `mqtt-profiler` compact behavioral context — room transition edges (`TRANSITIONS_TO`)

### Impact Analysis & Cached Action Recipes
- **Interactive Knowledge Graph Explorer Web App (`apps/knowledge-graph/`)**: Hosted on port `3300` at **`http://pocket-cloud.local:8080/knowledge-graph/`** with interactive topology canvas, node/edge inspection, room assignment, verification checkboxes, custom relationship editing (persisted & replicated across `web` nodes so live syncs never overwrite human curations), audit dashboard, and cached-action intent tester.
- **Impact Analysis**: `clusterctl graph impact device:cluster_power` or `host:node-android-2` traverses `POWERS`, `HOSTS`, `DEPENDS_ON`, and `CASTS_TO` edges to show blast radius and critical warnings before taking an action.
- **Cached Agentic Actions**: Natural-language intents (`"play dvd upstairs"`, `"lock all doors"`, `"cluster energy"`) resolve directly to parameterized, live-bound action recipes with SHA-256 graph fingerprint drift detection (`fresh` vs `stale_drift`) and mandatory confirmation guards (`critical_confirm`) for critical plugs (`cluster-power`, `freezer-power`, `ev-charger`, `workstation-power`).
- **Learned Actions**: Agents can record new multi-step recipes via `cluster_graph` (`action: "record"`) and track execution latency and verification stats over time.

---

## 4. Antigravity MCP + Skills Setup

Run once on any workstation:

```bash
./scripts/install-agy-tools.sh
```

This idempotently registers `android-cluster` in `~/.gemini/config/mcp_config.json` (preserving `waymark`, `google-sheets`, etc.), validates the skills under [`.agents/skills/`](../.agents/skills/), verifies all 27 MCP tools + 2 MCP resources over stdio, and runs `./scripts/clusterctl graph sync`.
