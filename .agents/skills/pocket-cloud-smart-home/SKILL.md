---
name: pocket-cloud-smart-home
description: Monitor and control Home Hub smart home rooms, Zigbee2MQTT devices, locks, Frigate NVR, and MQTT Profiler human behavioral context while protecting critical power plugs.
---

# Pocket Cloud Smart Home & Behavioral Context Playbook

Use this skill for inspecting or controlling smart-home devices, rooms, locks, power telemetry, Frigate cameras, or human behavioral patterns.

## 1. Safety First — Critical Power Plug Guardrails

NEVER turn `OFF` or `TOGGLE` any critical infrastructure plug configured in `~/.cluster/site-config.json` (`houseProfile.criticalDevices`) unless the user has explicitly asked and confirmed the specific risk (for example: `cluster-power`, `freezer-power`, `ev-charger`, `workstation-power`).

Both `cluster_home` and `cluster_graph` enforce `requiresConfirmation` on these plugs and refuse `OFF`/`TOGGLE` calls unless `confirmCritical: true` is passed intentionally after explicit user confirmation.

## 2. Canonical Controls

- **MCP Tool `cluster_home`**:
  - `action: "overview"` → unified Home Hub snapshot (floors, rooms, Zigbee2MQTT, Home Assistant, Frigate, Cluster Media).
  - `action: "rooms"` / `action: "room"`, `room: "kitchen"` → list rooms or inspect all devices & states in one room.
  - `action: "devices"`, `room` / `device` → search Z2M + HA entities.
  - `action: "control"`, `device: "Kitchen sink light"`, `state: "ON" | "OFF" | "TOGGLE"`, optional `brightness` (1–254), `colorTemp`. (Or omit `device` and pass `room` to switch all lights in that room.)
  - `action: "lock_all"` → locks configured door locks (`front door lock`, `back door lock`, `garage door lock`).
  - `action: "media"` → live Home Hub cluster media presence via MQTT.
- **MCP Tool `cluster_mqtt_profile`**:
  - `action: "ai_context"`, `budget: "compact" | "standard" | "deep"` → human behavioral routines, active rooms right now, silent/low-battery Zigbee devices, and automation opportunities.
- **CLI**:
  - `./scripts/clusterctl home [overview|rooms|room <id>|devices|control <device> <state>|lock-all|media]`
  - `./scripts/clusterctl mqtt-profile [status|summary|context|events|topics|anomalies]`
  - `./scripts/clusterctl energy`

## 3. Dependency Awareness

Before restarting or moving a smart-home node or singleton, run `cluster_graph` with `action: "impact"` on e.g. `host:node-android-2` (Zigbee2MQTT), `host:node-android-1` (Mosquitto), or `device:cluster_power` to see every downstream house integration, app, and topic affected.
