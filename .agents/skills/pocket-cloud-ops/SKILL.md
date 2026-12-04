---
name: pocket-cloud-ops
description: Operate the Pocket Cloud heterogeneous Android + Linux + macOS compute cluster using the Knowledge Graph cached actions, android-cluster MCP tools, and canonical clusterctl scripts.
---

# Pocket Cloud Operations & Knowledge Graph Playbook

Use this skill whenever managing, diagnosing, deploying to, or querying the **Pocket Cloud** cluster (`http://pocket-cloud.local:8080`).

## 1. Always Check the Knowledge Graph First (Cached Agentic Actions)

Instead of re-scanning inventory files or probing node IPs manually, resolve topology and repeatable recipes via the **Knowledge Graph**:

- **MCP (`android-cluster`)**:
  - `cluster_graph` with `action: "resolve"`, `intent: "..."` → maps intents like `"play dvd upstairs"`, `"cluster power"`, or `"lock all doors"` to cached, live-bound action recipes with safety metadata and drift detection.
  - `cluster_graph` with `action: "query"`, `type` / `room` / `host` / `query` → instant lookup of hosts, singletons, catalog apps, Docker containers, rooms, Zigbee devices, and media targets.
  - `cluster_graph` with `action: "impact"`, `nodeId: "host:node-android-1"` or `"device:cluster_power"` → dependency blast-radius traversal.
  - `cluster_graph` with `action: "sync"` → refreshes live topology, singleton active hosts, Home Hub devices, Disc Caster targets, and MQTT Profiler routines.
- **CLI**: `./scripts/clusterctl graph [summary|sync|query|neighbors|impact|actions|resolve|run]`

## 2. Canonical MCP Tools & Scripts

- **Fleet & Workloads**: `cluster_status`, `cluster_dispatch`, `cluster_broadcast`, `node_exec`, `node_service`, `node_logs`, `node_files`, `cluster_cleanup`.
- **Apps & Shared Libs**: `cluster_apps` (`list`, `deploy`, `start`, `stop`, `restart`, `rollback`, `remove`). Catalog entries in `apps/catalog.json` support `"sharedLibs": ["event-bus", "media-core"]` bundled automatically into `lib/_shared/<pkg>` and `"defaultNode"` pinning.
- **Singletons (Active-Standby)**:
  - `mosquitto` (`:1883`) → `./scripts/mqtt-ctl.sh`
  - `zigbee2mqtt` (`:8081`) → `./scripts/zigbee2mqtt-ctl.sh`
  - `node-red` (`:1880`) → `./scripts/node-red-ctl.sh`
- **Self-Healing & Verification**: `cluster_doctor` (`fix: true`), `cluster_verify`, `cluster_guardian`, `cluster_update` (tier 1 Wireless ADB -> tier 2 native `ClusterBridge` `PackageInstaller` -> tier 3 `termux-open`).
- **Distributed Waymark E2E Testing**: `./scripts/clusterctl e2e [status|setup|run]`. From Pocket Cloud AGY, Waymark E2E commands (`npm test`, `npm run test:e2e`, `npm run test:changed`) automatically route to the distributed runner (`workstation-1` + Android phones) unless `WAYMARK_E2E_LOCAL_ONLY=1` or local-only flags (`--headed`, `--debug`, `--ui`) are used.

## 3. Hard Safety & Platform Invariants

1. **Never stop/kill `cluster-agent` via its own HTTP API** expecting an HTTP response — use SSH `sv down/up "$SVDIR/cluster-agent"` or `./scripts/cluster-update.sh`.
2. **Never uninstall `com.tailscale.ipn`** on Android nodes (preserves tailnet identity).
3. **Never stage files in `/data/local/tmp`** for `run-as com.termux` or `run-as com.cluster.bridge`.
4. **Docker server host (`server-1`)** serves `cluster-agent` on port **`8088`** when **`8080`** is reserved for standby Zigbee2MQTT.
5. **macOS host (`mac-host-1`)** runs Node v16 under `launchd`; `shared/` libraries and `disc-caster` must remain zero-dependency CommonJS without `node:` specifiers or global `fetch()`.
6. **Never commit secrets or runtime artifacts**: `.cluster/`, `.cache/`, `inventory/nodes.json`, `inventory/nodes.md`, `*.apk`, `*.jks`, `*.keystore`.
