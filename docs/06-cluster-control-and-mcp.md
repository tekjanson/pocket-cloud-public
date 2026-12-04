# 06 — Cluster Control, `clusterctl`, Fleet Dashboard & MCP Server

This project exposes a unified control plane for both human operators and AI agents across all Android nodes in your cluster.

---

## 1. Architecture & Network Routing

Every node runs two local daemons:
1. **`cluster-agent`** (Node.js under `runit` on port `8080`): shell execution, job tracking, `runit` service management, live `svlogd` log streaming, file read/write/delete, atomic app deploys, and `Termux:API` hardware controls.
2. **`ClusterBridge`** (native Android APK foreground service on `127.0.0.1:8765`): OS telemetry, app launching, Accessibility UI automation, optional Device Owner actions, and the **Bluetooth mesh relay**.

### Automatic Transport Selection (`controller/lib/cluster.js`)
- When the controller workstation/host is on your **Tailscale** tailnet (`100.64.0.0/10` interface present), requests prefer each node's **Tailscale IP** (`100.x.y.z`), falling back to `<node>.local` mDNS, LAN IP, and finally **Bluetooth relay** through a neighboring online node.
- When the controller workstation is not joined to Tailscale, it prefers `<node>.local` mDNS → LAN IP → Tailscale IP → Bluetooth relay.

All control endpoints require the shared secret `CLUSTER_TOKEN` stored in `.cluster/cluster.env` (git-ignored) and `~/.cluster/node.env` on each phone.

---

## 2. `clusterctl` CLI

Run via `./scripts/clusterctl <subcommand>`:

```bash
# Fleet overview (LAN + Tailscale IPs, battery, thermals, ClusterBridge, BT peers)
./scripts/clusterctl status

# Execute a command on a specific node
./scripts/clusterctl exec node-android-1 "uname -m && node -v && python3 --version"

# Broadcast a command to all nodes (or filter by --role)
./scripts/clusterctl broadcast "uptime -p"
./scripts/clusterctl broadcast --role worker "free -h"

# Smart dispatch: automatically picks the node with most free RAM, lowest load & coolest battery
./scripts/clusterctl dispatch "python3 -c 'import os; print(os.cpu_count())'"

# Manage runit services and logs
./scripts/clusterctl service node-android-1 cluster-agent status
./scripts/clusterctl service node-android-1 cluster-agent restart
./scripts/clusterctl logs node-android-1 cluster-agent --lines 80

# Deploy a local Node/Python directory as a supervised runit service
./scripts/clusterctl deploy node-android-1 ./my-app my-app --cmd '"$PREFIX/bin/node" "$HOME/apps/my-app/index.js"' --port 3000 --npm

# Hardware controls (Termux:API + Tailscale intents)
./scripts/clusterctl hardware node-android-1 locate
./scripts/clusterctl hardware node-android-1 camera '{"cameraId":0}'
./scripts/clusterctl hardware node-android-1 tailscale '{"action":"connect"}'
```

---

## 3. Pocket Cloud HA Frontend & Local Fleet Dashboard

### Unified High-Availability URL (`http://pocket-cloud.local:8080`)
Every phone runs identical `cluster-agent` (`agent/ui.html`) and `mdns-responder` services with deterministic Active-Standby HA leader election:
- Whether **all phones are online or only one phone survives**, `pocket-cloud.local` resolves to a healthy leader phone (`ttl=15s`, automatic failover with RFC 6762 goodbye + unicast heartbeat election).
- Click any node card in the Fleet view to drill down (`#node/<id>`) into live CPU/RAM/disk/battery/thermals, Wi-Fi/Tailscale/ClusterBridge stats, `runit` services, top CPU processes, Bluetooth neighbors, and (once unlocked with `CLUSTER_TOKEN`) remote shell, service controls, and log viewing.
- API endpoints exposed by every node:
  - `GET /api/cluster/overview` — federated fleet summary and node cards (public read-only)
  - `GET /api/cluster/nodes/:nodeId/details` — per-node drill-down stats (public read-only)
  - `POST /api/cluster/nodes/:nodeId/proxy` & `POST /api/cluster/broadcast` — token-authenticated (`CLUSTER_TOKEN`) remote controls

### Local Workstation Dashboard
You can also launch the standalone local web console (binds `127.0.0.1:9090` and proxies authenticated requests to every phone):

```bash
./scripts/clusterctl dashboard --port 9090
```

Open `http://127.0.0.1:9090` to view cluster totals, per-node Tailscale/LAN IPs, service controls, log viewer, broadcast command runner, hardware locate buttons, and one-click rolling updates.

---

## 4. AI Agent Integration via MCP (`android-cluster`) & AGY Workspace Skills

`controller/mcp-server.js` implements a standard Model Context Protocol (MCP) stdio JSON-RPC 2.0 server with zero external dependencies, exposing **27 tools** and **2 read-only Knowledge Graph resources** (`pocketcloud://graph/summary`, `pocketcloud://graph/actions`).

### One-Command Setup (MCP + Skills + Knowledge Graph)

Run the idempotent setup script on any workstation (preserves existing entries like `waymark` and `google-sheets` in `~/.gemini/config/mcp_config.json`):

```bash
./scripts/install-agy-tools.sh
```

Workspace skills live under [`.agents/skills/`](../.agents/skills/) (`pocket-cloud-ops`, `pocket-cloud-media`, `pocket-cloud-smart-home`).

### Exposed MCP Tools
| Tool | Purpose |
|---|---|
| `cluster_status` | Live telemetry, IPs, CPU/RAM/disk, battery, services, and bridge status |
| `node_exec` | Run shell commands on a specific node (supports `async: true`) |
| `cluster_broadcast` | Parallel execution across all nodes or a role tag |
| `cluster_dispatch` | Auto-pick the healthiest node and execute a workload |
| `node_service` | `list`, `start`, `stop`, `restart`, `enable`, `disable`, `create`, `delete` `runit` / `systemd` services |
| `node_logs` | Read recent `svlogd` / journal log lines |
| `node_files` | List directories and read/write/delete files in node `$HOME` |
| `node_deploy` | Package and deploy a local app directory as a supervised service |
| `cluster_update` | Push atomic zero-USB remote updates (`agent`, `mdns`, `boot`, `watchdog`, `bridge`, `apt`, `apps`) |
| `node_hardware` | Trigger `Termux:API` hardware (`locate`, `torch`, `camera`, `sensors`, `tts`, `tailscale`) |
| `node_android` | Drive Android apps/UI (`info`, `apps`, `launch`, `ui_tree`, `ui_click`, `ui_tap`, `ui_swipe`, `ui_text`, `ui_action`, `reboot`) |
| `bt_mesh` | Inspect Bluetooth peers, scan, send peer messages, or relay HTTP calls over Bluetooth |
| `device_preflight` | Read-only USB ADB inspection before onboarding |
| `device_scrub` | Deep security & bloat scrub on USB phone |
| `cluster_sync` | Sync `inventory/nodes.json`, SSH config, and `peers.json` |
| `cluster_doctor` | Diagnose & auto-heal cluster drift (`fix: true`) |
| `cluster_verify` | Deterministic end-to-end cluster, HA failover, BT mesh, and MCP verification |
| `cluster_apps` | List hosted apps & Docker containers; deploy catalog apps (auto-bumps patch semver by default); bump/start/stop/restart/rollback/env |
| `cluster_energy` | Live cluster Watts/Voltage/Current/kWh power telemetry |
| `cluster_ideas` | Read/add/comment/vote on shared Brainstorming Lab ideas |
| `cluster_cleanup` | Reap leaked processes & prune caches |
| `cluster_agy` | Query AGY Core hosts/models/usage/sessions and manage headless worker queue |
| `cluster_guardian` | Inspect Guardian cogs, history, runs, and config |
| `cluster_mqtt_profile` | Inspect continuous MQTT behavioral profiles, events, topics, and anomalies |
| `cluster_graph` | Query, traverse, impact-analyze, resolve, record, and execute cached actions on the Knowledge Graph |
| `cluster_media` | Control Disc Caster, Kodi/VLC/Android/Browser playback, durable resume, and room-to-room handoff |
| `cluster_home` | Inspect Home Hub rooms/devices and control Zigbee2MQTT lights/locks with critical power plug guards |

### Example MCP Client Configuration

```json
{
  "mcpServers": {
    "android-cluster": {
      "command": "node",
      "args": [
        "/path/to/pocket-cloud/controller/mcp-server.js"
      ]
    }
  }
}
```
