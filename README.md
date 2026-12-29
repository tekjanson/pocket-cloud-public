# Pocket Cloud — Android & Linux Heterogeneous Compute Cluster

Turn spare, **unrooted Android phones (Android 10–15+)**, **Linux workstations/servers**, **macOS media nodes**, and **Raspberry Pi Kodi endpoints** into an AI-agent-operated, self-healing compute & smart-home cluster with a **unified HA federated frontend (`http://pocket-cloud.local:8080`)**, **Tailscale private mesh**, **Bluetooth secondary mesh + deep OS control (`ClusterBridge`)**, **Docker container auto-discovery**, **Shared AGY Core + AI Guardian**, **unified MQTT Event Bus & Media Core**, a **Systems Knowledge Graph with cached agentic actions**, **zero-USB atomic remote updates**, **`clusterctl` CLI**, and a **27-tool MCP server** (`android-cluster`) — with **zero root**, **zero Docker on phones**, and **autonomous hands-free recovery across reboots**.

---

## Verified Reference Fleet & Baseline Behavior

Validated across a **multi-node heterogeneous cluster** with live power telemetry measured via smart plug monitoring:

| Node | Platform / OS | Role / Singletons | Primary Port | Network Transports |
|---|---|---|---|---|
| `node-android-1` | Android 15 (SDK 35, `arm64-v8a`) | Worker, Web (`node-red` active singleton) | `:8080` | LAN + Tailscale + `ClusterBridge` (`:8765`) + BLE Mesh |
| `node-android-2` | Android 13 (SDK 33, Device Owner) | Worker, Web (`mosquitto` active MQTT singleton) | `:8080` | LAN + Tailscale + `ClusterBridge` (`:8765`) + BLE Mesh |
| `node-android-3` | Android 14 (SDK 34) | Worker, Web (`zigbee2mqtt` active singleton) | `:8080` | LAN + Tailscale + `ClusterBridge` (`:8765`) + Wireless ADB |
| `node-android-4` | Android 14/15 | Worker, Web, high-RAM/storage grab-and-go node | `:8080` | LAN + Tailscale + `ClusterBridge` (`:8765`) + BLE Mesh |
| `node-android-5` | Android 10–13 | Worker, Web | `:8080` | LAN + Tailscale + `ClusterBridge` (`:8765`) + BLE Mesh |
| `node-android-6` | Android 13 (Device Owner) | Worker, Web | `:8080` | LAN + Tailscale + `ClusterBridge` (`:8765`) + BLE Mesh |
| `workstation-1` | Ubuntu Linux workstation (`systemd --user`) | **Shared AGY Core**, **AI Guardian**, Docker host | `:8080` | LAN + mDNS (`workstation-1.local`) |
| `server-1` | Ubuntu Linux server (`systemd --user`, GPU + Docker) | Home Assistant, Frigate NVR, `zigbee2mqtt-ser2net` (`:6638`) | **`:8088`** *(port `8080` reserved for standby Zigbee2MQTT)* | LAN + Tailscale |

### Baseline Operational Characteristics

| Attribute | Verified Behavior |
|---|---|
| OS Support | Unrooted **Android 10–15+** (Termux + `runit` + `ClusterBridge` v1.1.6) & **Linux** (`systemd --user` + linger, zero-sudo) |
| Primary Network | **Tailscale VPN** (auto-detected CGNAT `100.64.0.0/10` across `tun0`/`tun1`...) + **subnet-scoped mDNS** (`<node>.local` + HA VIP `pocket-cloud.local`) + USB ADB break-glass |
| Secondary Network | **Bluetooth Mesh (`ClusterBridge` v1.1.6)**: BLE discovery + encrypted L2CAP/RFCOMM HTTP relay when Wi-Fi is offline |
| Cold-reboot recovery | **~2–3 minutes** end-to-end on Android (provided Screen Lock is `None` or `Swipe` for File-Based Encryption auto-unlock) |
| Android Node Services | `sshd` (`:8022`), `mdns-responder` (UDP `5353`, HA election), `cluster-agent` (`:8080`), `cluster-watchdog` (`runit`), `ClusterBridge` (`:8765`), plus hosted apps & active-standby singletons |
| Linux Host Services | `pocket-cloud-agent.service` (`systemd --user`), auto-discovered Docker containers, and optional AGY Core + Guardian |

---

## Architecture

```
     Operators • iPhone PWA • clusterctl • MCP (23 tools)
                                 │
    HA VIP: http://pocket-cloud.local:8080 (Subnet Election)
   Transports: Tailscale 100.64/10 • LAN mDNS • USB Tether
           ┌─────────────────────┼─────────────────────┐
           ▼                     ▼                     ▼
  ┌─────────────────┐   ┌─────────────────┐   ┌─────────────────┐
  │  Android Nodes  │   Workstation   │ Compute Server  │
  │ (node-1..node-6)│◄─►│ (workstation-1) │   │ (server-1:8088) │
  │ • Termux+runit  │BLE│ • systemd--user │   │ • systemd--user │
  │ • agent (:8080) │   │ • AGY Core CLI  │   │ • Docker Apps   │
  │ • Bridge(:8765) │   │ • AI Guardian   │   │ • HA / GPU      │
  │ • Singletons    │   │ • Live Repo Doc │   │ • ser2net :6638 │
  └─────────────────┘   └─────────────────┘   └─────────────────┘
```

---

## Pocket Cloud Studio UI (`http://pocket-cloud.local:8080`)

Served by whichever Android node holds the subnet HA leader lease (`mdns-responder` elects the lowest-priority healthy Android node on port `8080` per subnet) or directly via any node's LAN / Tailscale IP.

### 9 Built-In Views (Desktop Tabs & Mobile-First iPhone PWA)

| View | Route | Purpose |
|---|---|---|
| **Fleet** | `#fleet` / `#node/<id>` | Live fleet overview, quick-launch app chips, node cards with CPU/RAM/disk meters, and per-node drilldown (services, processes, Bluetooth peers, shell, hardware locate/torch/TTS) |
| **Apps** | `#apps` | Unified view of cluster-hosted `runit` apps (`waymark`, `home-hub`, active-standby singletons) and auto-discovered Docker containers with start/stop/restart/logs/rollback/env controls |
| **AGY** | `#agy` | Mobile-first **Shared AGY Core** coding studio: persistent chat sessions, streaming SSE output + collapsible tool badges, model/workspace/mode sheet, `/usage` quota gauges, and headless worker queue |
| **Resources** | `#resources` | Capacity headroom ranking (`Best next`), stacked CPU/RAM/Disk pool bars, placement matrix across hosted apps + Docker, orphan process alerts, and 1-click fleet cleanup |
| **Guardian** | `#guardian` | Autonomous **AI Self-Healing Guardian**: fleet mood, 72-sample free-RAM trend, Society of Cogs node lifecycle (`healthy`, `roaming`, `degraded`, `missing_transient`, `absent_accepted`), and sweep audit runs |
| **Power** | `#energy` | Live **Zigbee2MQTT** cluster power telemetry (Watts, Voltage, Current, PF, kWh, daily/monthly/yearly cost estimates, 100 W PC savings ratio, SVG trend chart, and MQTT broker config) |
| **Network** | `#mesh` | HA VIP status, **On The Go** grab-and-go phone readiness, LAN/Tailscale/mDNS topology table, and interactive Bluetooth mesh scan/ping/relay test console |
| **Console** | `#broadcast` | Parallel fleet broadcast (`cluster-broadcast`) and score-based workload dispatch (`cluster-dispatch`) |
| **README** | `#readme` | Live repository `README.md` viewer & editor with sticky desktop TOC, mobile jump index, GFM tables/code/alerts, peer cache sync, and **Audit with AGY** handoff |

On mobile screens (`<= 768px`), Pocket Cloud switches to a 4-slot bottom navigation bar (`Fleet`, `Apps`, `AGY`, `More`) with slide-up action/log sheets and `16px` inputs to prevent iOS zoom.

### Authentication & Device Pairing

- **Read-only status & viewing is open** on trusted LAN/Tailscale access so dashboards, README docs, telemetry, and status stay immediately visible.
- **Mutations & AGY execution require authorization** (`exec`, service/app actions, env updates, AGY chat/queue, Guardian triggers, README edits):
  - **1-Year Rolling Session Cookie (`pc_session`)**: HttpOnly, SameSite=Lax HMAC cookie valid for 365 days, refreshed on page loads and status checks alongside `localStorage` + `sessionStorage` + `IndexedDB` backups.
  - **Memorized Personal Unlock PIN**: Configure a 4–12 digit Personal PIN inside the **Unlock** modal (or via `./scripts/clusterctl auth pin set`), stored as a salted `scrypt` hash and replicated across all nodes so any browser, URL, or Home Screen PWA can unlock without returning to a computer.
  - **6-Digit Pairing PIN**: Run `./scripts/clusterctl auth pair` (or tap **Pair another device** in an already-unlocked browser) to generate a 5-minute 6-digit PIN replicated across all cluster peers; enter it under **Unlock** on iPhone Safari or another browser.
  - **1-Tap Unlock Link**: Run `./scripts/clusterctl auth link` to print `http://pocket-cloud.local:8080/#unlock=<token>`.
  - **API / CLI Auth**: `X-Cluster-Token: <token>`, `Authorization: Bearer <token>`, or `?token=<token>`.

---

## Quickstart: Onboarding Devices

### 1. New Android Phone (One-Command Onboarding)

1. **Prepare the phone physically (one-time)**:
   - Enable **Developer options → USB debugging** (and disable **Verify apps over USB** so ADB installs don't prompt).
   - Turn **OFF** **Google Play Store → Profile → Play Protect → Settings → Scan apps with Play Protect** so Play Protect never blocks self-signed OTA updates (`INSTALL_FAILED_VERIFICATION_FAILURE`).
   - Turn on **Wi-Fi** and **Bluetooth**.
   - *(Recommended for unattended reboots)* Set **Settings → Security & privacy → Screen lock → None** (or **Swipe**) so Android File-Based Encryption auto-decrypts on boot. Sign out personal Google/vendor accounts first if you want `--device-owner` enrollment.
   - Plug in via a data-capable USB cable and accept **Allow USB debugging?**.

2. **Inspect with preflight, then onboard**:
   ```bash
   # Read-only USB inspection (model, ABI, accounts, lock screen, warnings, suggested command)
   ./scripts/preflight-device.sh

   # Optional dry-run preview of deep security & bloat scrub
   ./scripts/scrub-device.sh --wipe-storage --wipe-personal

   # Single-command onboarding (automatically runs deep scrub unless --no-scrub is passed)
   ./scripts/onboard-node.sh node-2 --role worker,web --enable-accessibility
   # Add --device-owner if the phone has 0 signed-in accounts (unlocks remote reboot & silent OTA)
   ```

3. **Xiaomi MIUI / HyperOS Special Order**:
   - Enable Developer options → **Install via USB** and **USB debugging (Security settings)** *while* signed into the Xiaomi account, *before* signing out of Google + Xiaomi accounts for `--device-owner`.
   - If HyperOS blocks those toggles without a SIM card, skip them, run `./scripts/stage-apks.sh` to copy the 4 APKs (`Termux`, `Termux:Boot`, `Termux:API`, `ClusterBridge`) to `/sdcard/Download/cluster-apks/`, install them on-device via File Manager, then run `./scripts/onboard-node.sh ...` (which detects the matching APKs and skips `adb install`).
   - Pair Wireless Debugging once with `./scripts/pair-wireless-adb.sh <ip:port> <code> --node <id>` so Tier 1 Wireless ADB handles 0-tap Wi-Fi `ClusterBridge` updates (MIUI/HyperOS `PKMSImpl.assertCallerAndPackage` blocks silent `PackageInstaller` self-updates).

4. **One-time Tailscale sign-in**:
   - When `onboard-node.sh` opens Tailscale, sign in and enable **Always-on VPN** in **Android Settings → Network & internet → VPN → Tailscale**. Never uninstall `com.tailscale.ipn` when already present (preserves live tailnet keys).

### 2. New Linux Workstation or Server (Zero-Sudo)

`./scripts/onboard-host.sh` enrolls local or remote Linux machines under `systemd --user` (`pocket-cloud-agent.service`) with `loginctl enable-linger`, automatically bootstrapping user-space Node.js v22 LTS into `~/.local/node` if `node` is absent, and auto-detecting capabilities (`agy`, `docker`, `gpu`, `git`, `node`, `python3`):

```bash
# Enroll the local workstation (hosts Shared AGY Core & AI Guardian)
./scripts/onboard-host.sh --local --roles workstation,agy,worker

# Enroll a remote Linux compute/Docker server over SSH (custom port 8088, mDNS optional)
./scripts/onboard-host.sh --ssh user@server-1 --id server-1 --roles server,docker,worker --port 8088 --no-mdns
```

---

## Multi-App Hosting, Docker Auto-Discovery & Smart-Home Singletons

### Cluster Catalog & Ad-Hoc Hosted Apps (`runit`)

Companion apps (each maintained in its own standalone repository or mounted under `apps/<name>/` via `pocket-cloud-app.json` + `inventory/apps.local.json`) run behind the federated Pocket Cloud reverse proxy (`agent/apps-proxy.js`) via both path prefixes and `.local` virtual hosts:

| Example App | Port | Routes | Notes |
|---|---|---|---|
| **Home Hub** (`home-hub`) | `3100` | `http://pocket-cloud.local:8080/home-hub/` & `http://home-hub.local:8080/` | Unified smart-home overlay across Home Assistant (`server-1:8123`), Zigbee2MQTT (`:8081`), Frigate NVR (`:5000`), Node-RED (`:1880`), MQTT, critical plug guards, Floor Plan, and Video Tour Studio. See [`docs/09-house-ecosystem-and-home-hub.md`](docs/09-house-ecosystem-and-home-hub.md). |
| **External Web Apps** (e.g. `my-app`) | `3000+` | `http://pocket-cloud.local:8080/<app>/` & `http://<app>.local:8080/` | Register any Node/Python/Docker app via `inventory/apps.local.json` or `pocket-cloud-app.json`. Shared AGY Core lives on Pocket Cloud (`workstation-1`). |

```bash
# List both hosted apps and auto-discovered Docker containers
./scripts/clusterctl apps list

# Deploy, manage env, tunnel, and roll back catalog or custom apps
./scripts/clusterctl apps deploy home-hub --node all
./scripts/clusterctl apps env home-hub HA_TOKEN=<long-lived-token>
./scripts/clusterctl apps sync-env my-app ./path/to/app/.env --keys CLIENT_ID,CLIENT_SECRET
./scripts/clusterctl apps tunnel my-app --local-port 3000
./scripts/clusterctl apps restart home-hub --node all
./scripts/clusterctl rollback --app home-hub --node all

# Deploy any local directory as a supervised runit service
./scripts/clusterctl deploy all ./my-app my-app --cmd '"$PREFIX/bin/node" "$HOME/apps/my-app/index.js"' --port 3200 --npm
```

### Docker Container Auto-Discovery (`agent/docker-apps.js`)

Non-Termux Linux hosts with `docker` in `PATH` automatically discover all containers (`docker ps -a` + cached `docker inspect`) during telemetry polls:
- Infers web UI ports/schemes (`http` / `https`) from `HostConfig.PortBindings`, `ExposedPorts` (host network mode), and well-known images (`homeassistant`, `frigate`, `jellyfin`, `portainer`, `grafana`, `open-webui`, `ollama`, etc.), excluding non-HTTP ports (`22`, `1883`, `6638`, `8554`, etc.).
- Override metadata cleanly with container labels: `pocket-cloud.name`, `pocket-cloud.description`, `pocket-cloud.port`, `pocket-cloud.web` (`true`/`false`).
- Start, stop, restart, and tail logs directly from the **Apps** tab, node detail view, `clusterctl apps`, or `cluster_apps` MCP tool.

### Active-Standby Smart-Home Singletons

Mutual-exclusion controllers guarantee **at most one active instance runs cluster-wide** across Android phones and the backup Docker host (`server-1`):

| Singleton | Active Host | Port / Endpoint | Control CLI (`clusterctl` / script) |
|---|---|---|---|
| **Node-RED** | `node-android-1` | `:1880` (`http://node-red.local:8080/` & `:1880`) | `./scripts/clusterctl node-red status\|cutover-to-cluster\|sync-standby\|failover\|rollback-to-host` |
| **Zigbee2MQTT** | `node-android-3` | `:8081` (via `server-1:6638` ser2net) | `./scripts/clusterctl zigbee2mqtt status\|cutover-to-cluster\|sync-standby\|failover\|rollback-to-host` |
| **Mosquitto MQTT** | `node-android-2` | `:1883` / WS `:9001` (`100.64.0.12` / `192.0.2.12`) | `./scripts/clusterctl mqtt status\|cutover-to-cluster\|sync-standby\|failover\|repoint-clients\|rollback-to-host` |

---

## Shared AGY Core & AI Self-Healing Guardian

### Shared AGY Core (`agent/agy-core.js`)

`cluster-agent` on the workstation (`workstation-1`) wraps the local `agy` CLI (`--output-format stream-json`) and federates it securely to every node in the cluster (including roaming phones over Tailscale):
- **Live Streaming & Persistent Sessions**: Up to 50 saved sessions (`~/.cluster/agy-sessions.json`) with SSE tool-call badges, cancellation, and per-model `/usage` quota tracking (`5h` and `weekly` reset windows).
- **Conditional Cluster Context**: Injects live fleet/node/invariant background context only when prompts mention Pocket Cloud or infrastructure topics (with a 5-minute per-session cooldown) so general coding prompts stay completely clean.
- **Headless Worker Queue**: Enqueue background tasks (`--mode plan|auto|safe`) from UI, CLI, or MCP.

```bash
./scripts/clusterctl agy info
./scripts/clusterctl agy models
./scripts/clusterctl agy usage --refresh
./scripts/clusterctl agy workspaces
./scripts/clusterctl agy ask --workspace pocket-cloud "Audit startup scripts"
./scripts/clusterctl agy queue add --mode plan "Draft Whisper/Piper deployment plan"
```

### AI Self-Healing Guardian (`agent/guardian.js`)

Runs on the AGY host, continuously sampling compact cluster snapshots every 120s (retaining 72 snapshots and 30 sweep audit records):
- **Society of Cogs Lifecycle**: Tracks each node across `healthy` → `roaming` → `degraded` → `missing_transient` (default `15m` grace) → `absent_accepted` (automatically wakes back to `healthy` when returning online).
- **Safe Bounded Healing**: Diagnoses anomalies and executes allowlisted actions (`cleanup`, safe service restarts, singleton failover after `4m` offline — strictly forbidding killing `cluster-agent`, `sshd`, or `pocket-cloud-agent` via HTTP) with before/after verification metrics.
- **Modes**: `auto` (execute safe actions), `dry-run` (diagnose and propose only), or `off` (telemetry history only).

```bash
./scripts/clusterctl guardian status
./scripts/clusterctl guardian run --dry-run
./scripts/clusterctl guardian config --mode auto --grace-min 15
./scripts/clusterctl guardian accept <nodeId> --reason "Powered off for travel"
```

---

## Pocket Cloud On The Go (Roaming, Hotspot & USB Tethering)

Take any non-singleton Android node on the road while keeping access to the entire home cluster:
- **Subnet-Scoped HA Elections**: `mdns-responder` scopes `pocket-cloud.local` leader elections per IPv4 `/24` subnet so a roaming phone on an iPhone Personal Hotspot or laptop USB tether claims `pocket-cloud.local` locally without colliding with home LAN nodes.
- **Tailscale-First Cross-Subnet Proxy**: Both `cluster-agent` and the web UI detect cross-subnet requests and prefer Tailscale IPs (`100.64.0.0/10`) for peer communication and AGY SSE relay.

```bash
# Check travel readiness & recommended grab-and-go phone
./scripts/clusterctl travel status

# Fail over any active smart-home singletons off a node before unplugging it
./scripts/clusterctl travel prepare node-android-4 --failover

# Discover a USB-tethered phone (or fall back to ADB forward :18080) from a laptop
./scripts/clusterctl travel usb --adb-forward
```

---

## Zero-USB Updates, `ClusterBridge` v1.1.6 OTA & Maintenance

### Rolling Zero-USB Updates (`cluster-update.sh` / `controller/lib/updater.js`)

`./scripts/cluster-update.sh --all` updates `agent,mdns,boot,watchdog,bridge` by default over SSH/HTTP (skipping Android-only components on Linux hosts, and passing `README.md` alongside `agent/` so offline nodes keep a fresh bundled doc):

```bash
./scripts/cluster-update.sh --all
./scripts/cluster-update.sh --node node-android-1 --components agent,mdns,boot,watchdog
./scripts/cluster-update.sh --node server-1 --components agent
```

### `ClusterBridge` v1.1.6 3-Tier APK OTA Cascade

1. **Tier 1 — Wireless ADB**: Discovers `_adb-tls-connect._tcp` via `adb mdns services` and installs with `-r -i com.cluster.bridge` + `REQUEST_INSTALL_PACKAGES allow` (0-tap Wi-Fi upgrades on all ROMs including Xiaomi MIUI/HyperOS once paired once via `./scripts/pair-wireless-adb.sh <ip:port> <code> --node <id>`).
2. **Tier 2 — Native Silent OTA (`POST /api/android/update/apk`)**: Uses `PackageInstaller` with `USER_ACTION_NOT_REQUIRED` for 100% silent self-updates on AOSP Android 13–15 when `com.cluster.bridge` is installer-of-record (with Unknown Apps allowed or Device Owner and Play Protect scanning OFF).
3. **Tier 3 — Legacy Bootstrap**: Stages the APK over SSH/HTTP and triggers `termux-open` for a 1-tap prompt on `<1.1.0` nodes.

`ClusterBridge` v1.1.6 also holds both `PARTIAL_WAKE_LOCK` and `WifiManager.MulticastLock` to prevent mDNS/BLE drops while device screens stay off, and exposes BLE + encrypted L2CAP/RFCOMM relay, Accessibility UI automation (`ui-tree`/`ui-click`/`ui-tap`/`ui-swipe`), and Device Owner management on `127.0.0.1:8765`.

### Fleet Maintenance & Verification

```bash
# Reclaim leaked termux-api child processes, .npm/.cache caches, and rotated svlogd archives
./scripts/clusterctl cleanup all

# Sync live LAN/Tailscale IPs & versions into inventory/nodes.json, ~/.ssh/config & ~/.cluster/peers.json
./scripts/clusterctl sync

# Diagnose and auto-heal service drift, HA VIP issues, or BT mesh state
./scripts/clusterctl doctor --fix

# Deterministic end-to-end verification (optional --bt and --failover)
./scripts/verify-cluster.sh --bt --failover

# Roll back an app (.prev swap) or git commit (+ optional OTA push)
./scripts/cluster-rollback.sh --app waymark --node all
./scripts/cluster-rollback.sh --to <git-tag-or-commit> --push-ota
```

---

## `clusterctl` CLI Cheatsheet

```bash
# Fleet & execution
./scripts/clusterctl status [--json]
./scripts/clusterctl exec <node> "<command>"
./scripts/clusterctl broadcast [--role <role>] "<command>"
./scripts/clusterctl dispatch [--role <role>] "<command>"
./scripts/clusterctl service <node> <name> <start|stop|restart|enable|disable|status>
./scripts/clusterctl logs <node> <service> [--lines 100]

# Power
./scripts/clusterctl energy [refresh | config --host 100.64.0.12 --port 1883 --topic zigbee2mqtt/cluster-power --rate 0.16]

# Hardware, Android UI & Bluetooth Mesh
./scripts/clusterctl hardware <node> <locate|torch|vibrate|tts|camera|sensors|wifi-scan|tailscale> [json]
./scripts/clusterctl android <node> <info|apps|launch|ui-tree|ui-click|ui-tap|ui-swipe|ui-text|ui-action|update-status|reboot> [arg-or-json]
./scripts/clusterctl bt <node> <peers|inbox|scan|ping|send|relay> [arg-or-json]

# Standalone Fleet Dashboard (local workstation UI on :9090)
./scripts/clusterctl dashboard --port 9090
```

---

## MCP Server (`controller/mcp-server.js`) — 23 Tools

Configure `node /path/to/pocket-cloud/controller/mcp-server.js` as a stdio MCP server (`android-cluster`) for AI agents:

| Tool | Purpose |
|---|---|
| `cluster_status` | Live telemetry, Tailscale/LAN IPs, CPU/RAM/disk, battery, services, and `ClusterBridge` state |
| `node_exec` | Execute a shell command on a specific node (LAN, Tailscale, or Bluetooth relay) |
| `cluster_broadcast` | Run a command across all nodes (or `--role` subset) in parallel |
| `cluster_dispatch` | Auto-pick the healthiest node (free RAM, CPU load, thermal, charging) and run a workload |
| `node_service` | List, start, stop, restart, enable, disable, create, or delete `runit` / `systemd --user` services |
| `node_logs` | Fetch recent logs for a service on any node |
| `node_files` | List directories or read/write/delete files under a node's `$HOME` |
| `node_deploy` | Package and deploy a local directory to one or all nodes as a supervised service |
| `cluster_update` | Push atomic zero-USB remote updates (`agent`, `mdns`, `boot`, `watchdog`, `bridge`, `apt`, `apps`) |
| `node_hardware` | Control phone hardware (`locate`, `torch`, `vibrate`, `tts`, `notification`, `wifi-scan`, `sensors`, `camera`, `wakelock`, `tailscale`) |
| `node_android` | Control Android apps, Accessibility UI tree/taps/swipes, and Device Owner `reboot` |
| `bt_mesh` | Inspect BLE mesh peers, trigger scans, send messages, or relay HTTP over Bluetooth |
| `device_preflight` | Read-only ADB inspection of a USB-plugged phone before onboarding |
| `device_scrub` | Inspect (`dry-run`) or deeply scrub bloat apps, personal storage, and history on USB phone |
| `cluster_sync` | Sync live IPs & metadata across `inventory/nodes.json`, `~/.ssh/config`, and `~/.cluster/peers.json` |
| `cluster_doctor` | Diagnose cluster drift, down services, HA VIP, or BT mesh (`fix=true` auto-heals) |
| `cluster_verify` | Deterministic end-to-end cluster, auth, HA failover, BT mesh, and MCP verification |
| `cluster_apps` | List hosted apps & Docker containers; deploy catalog apps; start/stop/restart/rollback/env |
| `cluster_energy` | Read cluster plug Watts/Voltage/Current/kWh/cost, force MQTT refresh, or update broker config |
| `cluster_cleanup` | Reap leaked `termux-api` processes and prune safe caches across nodes |
| `cluster_agy` | Query AGY Core hosts/models/`usage`/workspaces/sessions, run streaming `ask`, or manage worker queue |
| `cluster_guardian` | Inspect Guardian health history/runs/cogs, trigger sweeps, configure mode/grace, or accept/reset cogs |
| `cluster_mqtt_profile` | Query continuous MQTT behavioral profiles, recent events, topics, anomalies & AI context |
| `cluster_graph` | Query, traverse, impact-analyze, and execute cached agentic actions on the Systems Knowledge Graph |
| `cluster_media` | Control Disc Caster, unified media playback, durable resume positions & room-to-room target handoff |
| `cluster_home` | Inspect Home Hub rooms/devices and control Zigbee2MQTT lights/locks with critical plug confirmation guards |

---

## HTTP API Quick Reference (`cluster-agent` `:8080`)

### Public Read-Only & Auth Endpoints
- `GET /health`, `GET /api/status[?refresh=1]`, `GET /api/ha/beacon`
- `GET /api/cluster/overview`, `GET /api/cluster/travel`, `GET /api/cluster/apps`, `GET /api/cluster/nodes/:id/details`
- `GET /api/apps`, `GET /api/docker/containers`, `GET /api/energy`
- `GET /api/docs/readme[?localOnly=1]` *(reads live repo `README.md` or federates to AGY/workstation peer, falling back to cache/bundled copy)*
- `GET /api/agy/{info,models,usage,workspaces,sessions,sessions/:id,queue}`
- `GET /api/guardian/{status,history,runs}`
- `GET /api/auth/status`, `POST /api/auth/session`, `POST /api/auth/pair/redeem`, `POST /api/auth/pin/unlock`, `POST /api/auth/logout`

### Authenticated Endpoints (`X-Cluster-Token`, `Bearer`, or `pc_session` cookie)
- `POST /api/exec`, `GET/DELETE /api/jobs/:id`, `POST /api/cluster/{broadcast,dispatch,cleanup}`, `POST /api/cluster/nodes/:id/proxy`
- `GET/POST /api/services`, `POST /api/services/:name/{start,stop,restart,enable,disable,status}`, `GET /api/services/:name/logs[/stream]`
- `GET/PUT/DELETE /api/files?path=...`, `POST /api/deploy`, `POST /api/apps`, `POST /api/apps/:name/{rollback,env}`, `DELETE /api/apps/:name`
- `POST /api/cluster/apps/:name/:action`, `GET /api/docker/containers/:name/logs`, `POST /api/docker/containers/:name/{start,stop,restart}`
- `POST /api/energy/{refresh,config}`, `POST /api/auth/pair/start`, `POST/DELETE /api/auth/pin`, `GET/POST /api/auth/config[/sync]`
- `PUT /api/docs/readme` *(writes repo `README.md` directly or via workstation peer & replicates cache)*, `POST /api/docs/readme/sync`
- `POST/DELETE /api/agy/...` (`chat`, `stream/:runId`, `runs/:runId/cancel`, `sessions`, `queue`)
- `POST /api/guardian/{run,config,cogs/:id/accept,cogs/:id/reset}`
- `POST /api/hardware/:action`, `/api/android/*`, `/api/bt/*`

---

## Key Platform Invariants & Security Hygiene

1. **Never kill `cluster-agent` via its own HTTP API** (`sv down/up "$SVDIR/cluster-agent"` over SSH or `systemctl --user restart pocket-cloud-agent.service` on Linux, or use `cluster-update.sh`).
2. **Never uninstall `com.tailscale.ipn`** on already-provisioned phones (preserves tailnet keys).
3. **Never stage files in `/data/local/tmp`** for `run-as com.termux` or `run-as com.cluster.bridge` (SELinux blocks reads — stream via `stdin`).
4. **Tailscale TUN names increment** (`tun0`, `tun1`, ...) — always detect CGNAT `100.64.0.0/10` across all interfaces.
5. **Android 13 (`SDK < 34`) ADB installs**: never pass `--bypass-low-target-sdk-block`; on Android 15 Termux, `ip addr` returns empty due to netlink restrictions (always use Node `os.networkInterfaces()` or `termux-wifi-connectioninfo`).
6. **Waymark holds NO AI core** — Shared AGY Core lives exclusively in Pocket Cloud (`workstation-1`).
7. **Primary Docker server (`server-1`) reserves port `8080`** for standby Zigbee2MQTT Web UI; `pocket-cloud-agent` runs on port **`8088`**.
8. **Git-ignored secrets**: Never commit `.cluster/`, `.cache/`, `inventory/nodes.json`, `inventory/nodes.md`, `*.apk`, `*.jks`, or `*.keystore`.

---

## Repository Layout & Documentation Index

| Path | Purpose |
|---|---|
| [`AGENTS.md`](AGENTS.md) | AI-agent operational runbook, canonical tooling table, and Android 12–15 invariants |
| [`agent/`](agent/) | Zero-dependency `cluster-agent` (`index.js`, `ui.html`, `agy-core.js`, `guardian.js`, `apps-proxy.js`, `docker-apps.js`, `mqtt-energy.js`, `VERSION`) |
| [`android-bridge/`](android-bridge/) | Native `ClusterBridge` v1.1.6 Android APK (`:8765`, BLE + encrypted L2CAP/RFCOMM mesh, Accessibility UI control, Device Owner, silent OTA) |
| `apps/` (optional local mount) | Standalone companion app repos cloned under `apps/<name>/` (with `pocket-cloud-app.json`) or mapped via `inventory/apps.local.json` |
| [`controller/`](controller/) | `clusterctl` CLI (`clusterctl.js`), 27-tool `mcp-server.js`, standalone `dashboard.js` (`:9090`), and modular `lib/` (`apps`, `cluster`, `doctor`, `graph`, `ops`, `updater`, `verify`) |
| [`shared/`](shared/) | Zero-dep CommonJS shared libraries: `app-kit`, `ui-kit`, `event-bus` (`pocketcloud/v1/#`), `command-bus`, `context-router`, `media-core`, `knowledge-graph`, `agent-harness`, `ai-eval`, `drive-indexer`, `paper-motion`, `user-twin`, `vault`, `voice-pack` |
| [`ble-lights/`](ble-lights/), [`tuya-lights/`](tuya-lights/), [`kodi/`](kodi/), [`sjcam-stream/`](sjcam-stream/) | Hardware/media daemons: Surplife BLE light bridge, local Tuya v3.3 AES bridge, Kodi media-caster addon, and Novatek/SJCAM Wi-Fi stream bridge |
| [`ios/`](ios/) | Pure SwiftUI `PocketCloud` (iOS 16+) & `PocketCloudWatch` (watchOS) companion apps (zero third-party packages) |
| [`docker/`](docker/) | Self-hosted AI & video stacks (`gpu-ai/`, `gpu-video-gen/`, `llama-rpc/`, `whisper-stt/`) |
| [`cloudflare/`](cloudflare/) | Stateless `*.pocket-cloud.dev` Cloudflare Worker subdomain router |
| [`firmware/`](firmware/) | ESP32/ESP32-S3/C6 firmwares (e-paper display, AMOLED watch, BLE proxy, Wi-Fi scout, drone bridge, OBD-II bridge, Whisper mic) |
| [`.agents/skills/`](.agents/skills/) | Workspace Antigravity skills (`pocket-cloud-ops`, `pocket-cloud-media`, `pocket-cloud-smart-home`) registered via `./scripts/install-agy-tools.sh` |
| [`scripts/`](scripts/) | Provisioning (`preflight-device.sh`, `scrub-device.sh`, `stage-apks.sh`, `onboard-node.sh`, `onboard-host.sh`, `setup-upstairs-pi3b-sdcard.sh`), AGY integration (`install-agy-tools.sh`), wireless ADB/USB (`pair-wireless-adb.sh`, `upgrade-bridge-usb.sh`, `usb-tether-connect.sh`), ops (`clusterctl`, `cluster-update.sh`, `cluster-rollback.sh`, `verify-cluster.sh`, `node-red-ctl.sh`, `zigbee2mqtt-ctl.sh`, `mqtt-ctl.sh`) |
| [`templates/`](templates/) | `runit` scripts (`cluster-agent`, `cluster-watchdog`, `mdns-responder`), `systemd` & `launchd` units, macOS media helpers, boot script (`00-server-boot.sh`), `mdns-responder`, `mosquitto`, `ser2net` & `steam-headless` templates |
| [`inventory/`](inventory/) | Schemas (`nodes.example.json`, `nodes.example.md`) — live `inventory/nodes.json` is git-ignored |
| [`docs/01-android-prep.md`](docs/01-android-prep.md) | Phase 1 — Android Device Preparation & Hardening |
| [`docs/02-termux-bootstrap.md`](docs/02-termux-bootstrap.md) | Phase 2 — Termux Bootstrap, Provisioning & `runit` Boot Architecture |
| [`docs/03-mdns-and-demo-web.md`](docs/03-mdns-and-demo-web.md) | Phase 3 — mDNS (`<node>.local`), Demo Status Server & SSH Client Config |
| [`docs/04-reboot-and-operations.md`](docs/04-reboot-and-operations.md) | Phase 4 — Reboot Behavior, Android 15 Quirks & Day-2 Operations |
| [`docs/05-cloudflare-tunnel-apps.md`](docs/05-cloudflare-tunnel-apps.md) | Phase 5 — Cloudflare Tunnel & Deploying App Services (e.g. Waymark) |
| [`docs/06-cluster-control-and-mcp.md`](docs/06-cluster-control-and-mcp.md) | Phase 6 — Cluster Control, `clusterctl`, Fleet Dashboard & MCP Server |
| [`docs/07-bluetooth-mesh-and-bridge.md`](docs/07-bluetooth-mesh-and-bridge.md) | Phase 7 — `ClusterBridge` APK, Bluetooth Mesh & Deep OS Control |
| [`docs/08-remote-updates-and-onboarding.md`](docs/08-remote-updates-and-onboarding.md) | Phase 8 — Mystery-Device Onboarding & Zero-USB Remote Updates |
| [`docs/09-house-ecosystem-and-home-hub.md`](docs/09-house-ecosystem-and-home-hub.md) | Phase 9 — House Ecosystem Architecture & Home Hub Guide |
| [`docs/10-mqtt-profiler-and-usage-intelligence.md`](docs/10-mqtt-profiler-and-usage-intelligence.md) | Phase 10 — MQTT Profiler & Human Behavioral Intelligence |
| [`docs/11-media-bus-and-knowledge-graph.md`](docs/11-media-bus-and-knowledge-graph.md) | Phase 11 — MQTT Event Bus, Media Core, Knowledge Graph & AGY Skills |

### Standalone Public Companion Repositories

| Repository | Purpose |
|---|---|
| [`pocket-cloud-pocket-call`](https://github.com/tekjanson/pocket-cloud-pocket-call) | Full-duplex voice copilot line (Polly, Kokoro TTS, Whisper STT, async worker dispatch) |
| [`pocket-cloud-even-caster`](https://github.com/tekjanson/pocket-cloud-even-caster) | Even Realities G2 generative AGY HUD, RTMP/Frigate video caster & EvenHub app |
| [`pocket-cloud-video-studio`](https://github.com/tekjanson/pocket-cloud-video-studio) | Agentic YouTube Video Studio with GPU voice cloning & 2.5D articulated physics/animation |
| [`pocket-cloud-cad-studio`](https://github.com/tekjanson/pocket-cloud-cad-studio) | Parametric 3D CAD Studio (`build123d` + `print_kit` DFM + Three.js viewer) |
| [`pocket-cloud-knowledge-graph`](https://github.com/tekjanson/pocket-cloud-knowledge-graph) | Systems knowledge graph, impact analysis & dependency explorer |
| [`pocket-cloud-home-hub`](https://github.com/tekjanson/pocket-cloud-home-hub) | Local-first smart-home overlay for Zigbee2MQTT, locks, cameras & critical plug guards |
| [`pocket-cloud-agent-studio`](https://github.com/tekjanson/pocket-cloud-agent-studio) | Event-driven MQTT agent builder, autonomous workflows & cadence metrics |
| [`pocket-cloud-remote-caster`](https://github.com/tekjanson/pocket-cloud-remote-caster) | LinknLink & IR/RF universal remote studio, signal lab & sensor bridge |
| [`pocket-cloud-drone-caster`](https://github.com/tekjanson/pocket-cloud-drone-caster) | Wired dual ATOM Echo Wi-Fi drone controller, live FPV & G2 stream |
| [`pocket-cloud-riddles-diary`](https://github.com/tekjanson/pocket-cloud-riddles-diary) | Floating e-ink parchment AI notebook for Onyx Boox & Android |
| [`pocket-cloud-sound-caster`](https://github.com/tekjanson/pocket-cloud-sound-caster) | Whole-house Google Cast speaker & local intercom controller |
| [`pocket-cloud-media-caster`](https://github.com/tekjanson/pocket-cloud-media-caster) | Unified local TV remote & streaming target handoff |
| [`pocket-cloud-disc-caster`](https://github.com/tekjanson/pocket-cloud-disc-caster) | Optical disc streaming & playback controller |
| [`pocket-cloud-game-caster`](https://github.com/tekjanson/pocket-cloud-game-caster) | Dynamic local game streaming & Stadia gamepad routing |
| [`pocket-cloud-paper-caster`](https://github.com/tekjanson/pocket-cloud-paper-caster) | Live e-paper dashboard composer & ESP32 display renderer |
| [`pocket-cloud-mqtt-profiler`](https://github.com/tekjanson/pocket-cloud-mqtt-profiler) | Local MQTT telemetry recorder & behavioral context profiler |
| [`pocket-cloud-vision-lab`](https://github.com/tekjanson/pocket-cloud-vision-lab) | On-device Android computer vision & VLM workbench |
| [`pocket-cloud-esp-flasher`](https://github.com/tekjanson/pocket-cloud-esp-flasher) | Cluster & browser Web Serial / OTA ESP32 firmware flasher |
| [`pocket-cloud-work-timeline`](https://github.com/tekjanson/pocket-cloud-work-timeline) | Cross-repo git & release timeline stitched into the Knowledge Graph |
| [`pocket-cloud-qa-recon`](https://github.com/tekjanson/pocket-cloud-qa-recon) | Reverse-engineer products/APIs into requirements & QA matrices |
| [`pocket-cloud-site-pulse`](https://github.com/tekjanson/pocket-cloud-site-pulse) | Cloudflare GraphQL traffic analytics & Waymark blog syndication dashboard |
| [`pocket-cloud-christmas-caster`](https://github.com/tekjanson/pocket-cloud-christmas-caster) | Holiday lights, Govee, music, fireplace & 6-button panel studio |
| [`pocket-cloud-game-studio`](https://github.com/tekjanson/pocket-cloud-game-studio) | Game Studio org hub, TV launcher & pitch backlog |
| [`pocket-cloud-chrono-spark`](https://github.com/tekjanson/pocket-cloud-chrono-spark) | Chrono-Spark 3D sky-platformer action RPG |
| [`pocket-cloud-g2-brick-breaker`](https://github.com/tekjanson/pocket-cloud-g2-brick-breaker) | Minimalist Brick Breaker game for Even Realities G2 (EvenHub) |
| [`pocket-cloud-civic-voice`](https://github.com/tekjanson/pocket-cloud-civic-voice) | Democracy.io civic voice MCP server, CLI & stance bank |
| [`Waymark`](https://github.com/tekjanson/Waymark) | Turn Google Sheets into interactive tools (checklists, kanban, blogs, trackers) |
| [`blink-the-end`](https://github.com/tekjanson/blink-the-end) | 2D action roguelite + wetware deck duel + Android/iOS app |
