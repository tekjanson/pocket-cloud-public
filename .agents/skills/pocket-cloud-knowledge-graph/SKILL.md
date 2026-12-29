---
name: pocket-cloud-knowledge-graph
description: Maintain, grow, and govern the Pocket Cloud Systems Knowledge Graph, application semver version control, shared-library interlinks, recurring AI curation workloads, and deterministic Waymark-to-Drive shared AI context sync for Gemini.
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
- **Hourly Waymark-to-Drive Gemini Context Sync (`systemd --user`)**:
  - `pocket-cloud-context-sync.timer` fires hourly (`pocket-cloud-context-sync.service`) and invokes `./scripts/sync-gemini-context.sh` (`flock` lock `~/.cluster/logs/gemini-context-sync.lock`, log `~/.cluster/logs/gemini-context-sync.log`) to run `clusterctl graph code index` → `clusterctl graph sync` → `clusterctl graph context-sync run`.

---

## Workload 5: Deterministic Waymark-to-Drive Shared AI Context Sync (Gemini Bridge)

Keeps Google Gemini grounded in current Pocket Cloud architecture, roadmaps, and smart home topology using an idempotent, privacy-audited Drive folder shared with a Gemini Gem.

1. **When to Run**
   - After shipping major features, adding or deploying apps, editing `shared/*` libraries, updating Waymark roadmaps/workboards, or before starting a Gemini brainstorming session (runs automatically every hour via `pocket-cloud-context-sync.timer`).
2. **Commands & Interfaces**
   - **Full chained pipeline (recommended after code changes):** `./scripts/sync-gemini-context.sh` (`clusterctl graph code index` → `clusterctl graph sync` → `clusterctl graph context-sync run` under `flock`).
   - **CLI:**
     - `./scripts/clusterctl graph context-sync status`
     - `./scripts/clusterctl graph context-sync preview [--out-dir DIR]` (or `run --dry-run` — zero Drive writes)
     - `./scripts/clusterctl graph context-sync run [--force] [--no-docs] [--no-sheets]`
   - **MCP:**
     - `cluster_graph(action: "context_sync_status")`
     - `cluster_graph(action: "context_sync", dryRun?: false, force?: false, includeDocs?: true, includeSheets?: true)`
   - **Web API (`apps/knowledge-graph/server.js`):** `GET /api/context-sync/status` and `POST /api/context-sync/run`.
3. **Published Bundle, Determinism & Idempotency**
   - Publishes 9 files inside the private Drive folder `"Pocket Cloud — Shared AI Context"` (fits Gemini Gem's 10-file cap):
     - **6 compact Google Docs (≤30 KB each):** `00 — README: Gemini Self-Configuration Guide`, `01 — Pocket Cloud Executive Brief & Cluster Topology`, `02 — Projects & Codebase Map`, `03 — Active Roadmaps, Workboards & Momentum`, `04 — Smart Home, Hardware & Media Topology`, `05 — Waymark Ecosystem & Gemini Collaboration Guide`.
     - **3 native Waymark sheets:** `Pocket Cloud — AI Context Hub` (`linker`), `Pocket Cloud — Projects & Architecture Index` (`knowledge`), `Pocket Cloud — Brainstorm Inbox` (`kanban`).
   - Tracks Drive file IDs and SHA-256 digests in `~/.cluster/gemini-context-sync.json` (authenticated via Waymark OAuth at `~/.config/gcloud/waymark-oauth-token.json`), updating existing Drive files in place (`PATCH` / sheet update) and skipping unchanged files (zero writes) unless `--force` is passed.
4. **Bidirectional Brainstorm Inbox Read-Back & Anti-Echo**
   - `Pocket Cloud — Brainstorm Inbox` is create-once / append-only: sync seeds it only when newly created or completely empty and never clears or overwrites user or Gemini rows.
   - Running `./scripts/clusterctl graph sync` automatically ingests `Brainstorm Inbox` back into the Knowledge Graph (`highSignalRe` matches `ai context|brainstorm inbox`).
   - Anti-echo filtering (`getExcludedContextDocIds` in `shared/knowledge-graph/collectors.js`) excludes the generated `00`–`05` Context Docs from `drive-catalog` and `gumbridge-discourse` ingestion so generated snapshots never echo back into the graph.
5. **Private Drive Folder & Fail-Closed Privacy Invariants**
   - `"Pocket Cloud — Shared AI Context"` is strictly private and MUST NEVER be linked from the public `primary-linker` sheet (`waymark_community`). Code explicitly blocks any write targeting or referencing `PRIMARY_LINKER_SHEET_ID`.
   - `compileContextBundle` + `sanitizeAndAuditBundle` enforce `privacyMax: "private"` (never `vault`), exclude `person`/`identity`/`contact` nodes and sensitive denylist terms (`vault`, `password`, `secret`, `token`, `oauth`, `contact`, `rsvp`, `calorie`, `ledger-contact`, etc.), scrub emails/home addresses and secret tokens, and abort fail-closed if any violation remains.
