# MQTT Profiler & Human Usage Intelligence (`mqtt-profiler`)

**MQTT Profiler** is a zero-dependency, read-only Pocket Cloud service that passively records all Mosquitto MQTT traffic (`#`), classifies raw packets into semantic behavioral events, persists structured history in native SQLite WAL (`node:sqlite`), and compiles AI-ready behavioral dossiers showing how humans actually use the smart home and compute cluster.

---

## 1. Architecture & High Availability

- **Service Endpoint**: `http://pocket-cloud.local:8080/mqtt-profiler/` (vhost `http://mqtt-profiler.local:8080/`, direct port `:3200` on all 6 Android `web` nodes).
- **Read-Only Passive Tap**: Uses an isolated MQTT v3.1.1 client (`lib/mqtt-tap.js`) with no `publish()` capability. It never commands devices or touches critical power plugs.
- **Persistent Storage**: Writes batched SQLite WAL transactions to `~/.cluster/mqtt-profiler/traffic.db` (outside `~/apps/mqtt-profiler` so app redeploys and rollbacks preserve all historical telemetry).
- **Peer Catch-Up Sync**: On startup and on demand (`POST /api/sync/pull`), instances query healthy peers via `/api/export/messages` and deduplicate missing windows (`topic + payload_sha1 + ±2s`) if a phone rebooted.
- **Auto-Failover Broker Tracking**: Polls the local `cluster-agent` to automatically follow the active Mosquitto singleton if it moves between nodes.

---

## 2. Classification & Behavioral Attribution

Raw MQTT packets are classified into `raw_messages`, `topic_registry`, `hourly_rollups`, `semantic_events`, `transitions`, and `appliance_sessions`:

1. **Retained Burst Filtering**: Retained state snapshots (`retain === true`) seed initial device baselines silently and update `topic_registry` (deduplicated by `payload_sha1`) without inflating human activity counts or routines.
2. **Noise Isolation**: `zigbee2mqtt/bridge/logging` is tagged `bridge_log` with short retention (2 days default) and excluded from behavioral analytics and default Firehose views.
3. **Causal Attribution (`actor_guess`)**:
   - `human_physical_button`: Physical Zigbee remote/button actions (`single`, `double`, `hold`) and resulting `/set` or light changes within 4s.
   - `human_physical_lock` / `human_presence` / `human_physical_sensor`: Door lock changes, mmWave/motion occupancy, and door/pantry contact sensors.
   - `automation_circadian`: Simultaneous multi-light `color_temp`/`brightness` adjustments without state toggles.
   - `automation_nodered`: Node-RED flows (e.g. `Garage door lock` correlated with `garage-door-plug` motor power).
   - `human_appliance_usage`: Power threshold sessions with hysteresis (`garage-door-plug`, `coffee-maker-plug`, `workstation-power`, `ev-charger`, accent lamps).
   - `human_manual_or_physical` / `app_or_automation_command`: Direct physical wall toggles or Home Assistant/Home Hub commands.

---

## 3. HTTP API & AI Integration

All routes are served under `/mqtt-profiler`:

- `GET /api/health` — Tap connection, total captured messages, unique topics, DB size MB.
- `GET /api/overview?days=7` — Dashboard snapshot (`tap`, `db`, `profile`, `cluster`, `config`).
- `GET /api/profile?days=7` — Full structured JSON profile (`meta`, `rightNow`, `dailyRhythm`, `rooms`, `devices`, `actorBreakdown`, `routines`, `automationOpportunities`, `trafficBreakdown`, `recentHumanTimeline`).
- `GET /api/profile/ai-context?days=7&budget=compact|standard|deep&format=markdown|json` — Prompt-ready Markdown dossier tailored for LLM context windows (`compact` ~600–900 tokens, `standard` ~1.5k–2.5k tokens, `deep` full tables & sequences).
- `GET /api/messages` — Search historical raw MQTT traffic (`q`, `topic`, `prefix`, `class`, `room`, `device`, `includeRetained`, `includeBridgeLogs`, `since`, `until`, `limit`, `offset`).
- `GET /api/events` — Search semantic behavioral events (`q`, `room`, `device`, `type`, `actor`, `limit`, `offset`).
- `GET /api/topics` & `GET /api/devices` — Full topic registry and device catalog with usage ratios.
- `GET /api/stream` — Real-time SSE feed (`hello`, `message`, `semantic_event`, `stats`, `synthesis`).
- `POST /api/ai/synthesize` & `GET /api/ai/run-stream/:runId` — Trigger and stream an on-demand AGY deep behavioral synthesis saved to SQLite and replicated to peers.
- `POST /api/sync/pull` & `POST /api/maintenance/prune` — Manual peer backfill and retention pruning.

### CLI & MCP Tooling

```bash
# Deploy or update across all 6 Android web nodes
./scripts/clusterctl apps deploy mqtt-profiler

# CLI inspection
./scripts/clusterctl mqtt-profile status
./scripts/clusterctl mqtt-profile context --days 7 --budget compact
./scripts/clusterctl mqtt-profile events --room kitchen --limit 20
./scripts/clusterctl mqtt-profile topics --limit 30
./scripts/clusterctl mqtt-profile anomalies
./scripts/clusterctl mqtt-profile synthesize --days 7
```

MCP tool `cluster_mqtt_profile` exposes `status`, `profile`, `ai_context`, `events`, `messages`, `topics`, `anomalies`, and `synthesize` directly to AI coding agents.
