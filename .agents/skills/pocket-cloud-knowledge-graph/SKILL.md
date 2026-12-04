---
name: pocket-cloud-knowledge-graph
description: Maintain, grow, and govern the Pocket Cloud Systems Knowledge Graph, application semver version control, shared-library interlinks, and recurring AI curation workloads.
---

# Pocket Cloud Knowledge Graph & App Version Control Playbook

Use this skill whenever asked to **refresh, expand, audit, or govern** the Pocket Cloud Systems Knowledge Graph (`http://pocket-cloud.local:8080/knowledge-graph/`), verify **application version parity** across `apps/catalog.json`, `package.json`, `apps/version-history.json`, and live cluster hosts, or run **periodic AI curation workloads** to eliminate gaps and drift.

---

## Workload 1: Live Graph Refresh & Growth Verification

Run a full live sync across all 12 data sources and verify topological health and growth over time:

1. **Sync Live Telemetry & Repo State**
   - MCP: `cluster_graph(action: "sync", live: true)`
   - CLI: `./scripts/clusterctl graph sync`
2. **Check Connectivity & Growth Deltas**
   - MCP: `cluster_graph(action: "audit")` and `cluster_graph(action: "growth", limit: 20)`
   - CLI: `./scripts/clusterctl graph audit` and `./scripts/clusterctl graph growth`
   - **Health Invariants**:
     - `connectedComponents === 1` (single connected systems graph)
     - `isolatedNodeCount === 0` (every host, app, `shared_lib`, integration, automation, tool, room, and device is linked)
     - Check `deltaFromPrevious` in `growth` to confirm nodes, edges, and verified percentage trend upward as new hardware/apps are added.
3. **Inspect Live App Parity**: Also trigger `POST http://pocket-cloud.local:8080/knowledge-graph/api/sync` if the web UI was updated remotely so the hosted app snapshot matches the workstation CLI snapshot.

---

## Workload 2: Application Version Control & Shared-Lib Interlink Governance

The Knowledge Graph models every hosted app (`app:*`), every shared library under `shared/` (`shared_lib:*`), `USES_LIB` edges, `apps/catalog.json` versions, local `<app>/package.json` versions, `apps/version-history.json` release logs, `git status` dirty files, and live per-host `deployedVersions`.

1. **Pull the Version Control Report**
   - MCP: `cluster_graph(action: "versions")`
   - CLI: `./scripts/clusterctl graph versions`
2. **Check Shared-Library Blast Radius Before Deploying**
   - When `shared/event-bus`, `shared/media-core`, or `shared/knowledge-graph` changes (`dirtyFilesCount > 0`), traverse reverse `USES_LIB` edges:
     - MCP: `cluster_graph(action: "impact", nodeId: "shared_lib:event-bus")`
     - CLI: `./scripts/clusterctl graph impact shared_lib:knowledge-graph`
   - Every `app:*` node returned must be re-deployed so `_shared/<lib>` is freshly bundled.
3. **Resolve Version Drift (`fleet_drift`, `catalog_pkg_mismatch`, `missing_history`, `not_deployed`)**
   - Use canonical deploy tooling (never manual scp/rsync):
     - `./scripts/clusterctl apps deploy <app-name>` (auto-bumps patch semver, syncs `catalog.json`, `package.json`, and `apps/version-history.json`, and pushes to target hosts)
     - Pass `--no-bump` only when re-deploying an already-bumped version to align lagging hosts.
   - After deploying, run `./scripts/clusterctl graph sync && ./scripts/clusterctl graph versions` to confirm `driftCount === 0` and record the new version snapshot in `history`.

---

## Workload 3: Logical Inference & Human-in-the-Loop Gap Closing

1. **Pull Open Contradictions & Proposals**
   - MCP: `cluster_graph(action: "proposals")`
   - CLI: `./scripts/clusterctl graph questions`
2. **Deduce What Logic Can Prove First**
   - Cross-check live sources before bothering the user:
     - Z2M group membership (`MEMBER_OF`), Node-RED flow wiring (`TRIGGERS` / `CONTROLLED_BY`), Home Hub `house-model.js`, Game Caster / Disc Caster target rooms, Floorplan geometry (`ADJACENT_TO`), and CAD Studio print subtasks.
   - If evidence proves a fact unambiguously, apply it via:
     - MCP: `cluster_graph(action: "curate", nodeId: "...", patch: { roomId: "...", verified: true, notes: "..." })`
     - CLI: `./scripts/clusterctl graph curate <nodeId> --room <roomId> --verify --note "..."`
3. **Ask the User Only for Physical Ambiguities**
   - Present remaining `proposals` / `contradictions` concisely with their evidence and options.
   - Persist answers immediately via `cluster_graph(action: "accept_proposal", proposalId: "...", optionIndex: N)` or `dismiss_proposal` so overrides survive all future syncs.

---

## Workload 4: Recurring / Scheduled AI Maintenance Triggers

To keep the Knowledge Graph growing and version-aligned automatically:

- **Antigravity Recurring Schedule (`/schedule`)**:
  - Run a periodic workload (e.g., daily or after major app work):
    `"Load the pocket-cloud-knowledge-graph skill, run sync + audit + versions + growth, resolve any provable links, flag any version drift or dirty shared_lib impacts, and summarize deltas + open human questions."`
- **Cluster Headless Worker Queue (`clusterctl agy`)**:
  - Queue a maintenance pass via `./scripts/clusterctl agy ask "..."` (or `cluster_agy` MCP tool).
- **Web App Auto-Sync**:
  - `apps/knowledge-graph/server.js` automatically syncs every 5 minutes and exposes `/api/graph`, `/api/audit`, `/api/versions`, `/api/sync`, and `/api/proposals/:id/accept`.
