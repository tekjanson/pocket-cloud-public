# House Ecosystem Architecture & Home Hub Guide

This document maps the house smart-home ecosystem, physical layout, automations, and the **Home Hub** (`home-hub`) overlay running on Pocket Cloud.

---

## 1. Infrastructure Topology (6 Active Pillars)

| Component | Active Host | Port / Endpoint | Role |
|---|---|---|---|
| **Pocket Cloud HA VIP** | `pocket-cloud.local` (`node-android-1` leader) | `:8080` | HA reverse proxy, cluster orchestration, cluster power telemetry |
| **Mosquitto MQTT** | `node-android-2` (active-standby singleton) | `:1883` / WS `:9001` | Central pub/sub bus (`zigbee2mqtt/#`, `homeassistant/#`, `nodered/status`) |
| **Zigbee2MQTT v2.7.2** | `node-android-3` (active-standby singleton) | `:8081` | Zigbee mesh devices & groups via ZStack3x0 coordinator (`server-1:6638` ser2net) |
| **Node-RED v4.0.9** | `node-android-1` (active-standby singleton) | `:1880` | `smartHome` project flows (buttons, locks, garage door automation) |
| **Home Assistant** | `server-1` (Docker, host network) | `:8123` | Integrations, entities, multi-floor rooms & areas |
| **Frigate NVR** | `server-1` (Docker + USB Coral EdgeTPU) | `:5000` | RTSP camera streams, go2rtc, hardware acceleration, object detection |
| **Home Hub** | All Android `web` nodes (HA proxy) | `:3100` (`/home-hub/`) | Unified smart-home overlay across all pillars |

### Data & Control Flow
1. **Zigbee Devices** <-> USB Zigbee 3.0 Dongle on `server-1` (`/dev/ttyACM0`) <-> `zigbee2mqtt-ser2net` (`:6638`) <-> **Zigbee2MQTT** on `node-android-3` <-> **Mosquitto MQTT** on `node-android-2`.
2. **Node-RED** on `node-android-1` listens to MQTT (`zigbee2mqtt/#`) and Home Assistant WebSocket to run physical remote toggles, hold-to-lock-all, and garage door automation.
3. **Home Assistant** on `server-1` connects to Mosquitto (`100.64.0.12:1883`) plus LAN/cloud integrations (thermostats, EVs, smart plugs, locks, cameras, appliances).
4. **Home Hub** runs on every Android `web` node behind `http://pocket-cloud.local:8080/home-hub/`, combining direct MQTT + Frigate HTTP + Cluster Agent + optional HA REST API into one real-time SSE-driven UI. Custom site topology and device overrides live in `~/.cluster/site-config.json` and `~/.cluster/home-hub-floorplan.json`.

---

## 2. Example Floor-by-Floor House Topology

### Upstairs (Level 2)
- **Primary Bedroom (`bedroom`)**: Bedside lamps (`bedroom_lamp_left`, `bedroom_lamp_right`), overhead fixtures, smart outlet (`bedroom-tv-plug`), repeater router plug, wireless scene buttons, IR TV/HVAC.
- **Bedroom 2 (`bedroom_2`)**: Dimmer lamp (`bedroom2_lamp`), smart plug, reading light, wireless dimmer button, temp/humidity sensor, smart speaker, and Frigate camera `bedroom2_cam`.
- **Upstairs Bathroom (`upstairs_bathroom`)**: Smart exhaust fan switch, temp/humidity meter, smart speaker.

### Downstairs (Level 1)
- **Kitchen (`kitchen`)**: Island fan & lights, sink light, pantry light, smart outlet (`kitchen-appliance-plug`), Smart Display.
- **Dining Room (`dining_room`)**: Smart thermostat (`climate.dining_room`), ceiling bulbs, temp/humidity sensor.
- **Living / Sitting Room (`living_room`)**: Overhead bulbs, accent lamps, mmWave presence sensor, temp/humidity sensor, voice satellites, smart display.
- **Office (`office`)**: Color ceiling bulbs, desk lamp, ambient lighting, 3D printer plug, temp/humidity sensor, critical workstation power plug (`workstation-power`).
- **Media Room (`media_room`)**: Smart TV, media backlight, temp/humidity sensor, smart speaker.
- **Foyer & Entry (`foyer`)**: Front/back door smart locks (`front_door_lock`, `back_door_lock`), entry light, motion sensor, entry remote.
- **Garage (`garage`)**: EV charger critical plug (`ev-charger`), garage door smart lock, freezer critical plug (`freezer-power`), garage door motor power monitor (`garage-door-plug`).

### Basement (Level -1) & Outdoors
- **Basement & Utility**: Water heater/filter telemetry, leak sensors, Google Cast speakers, and utility smart plugs (`cluster-power` monitors the Pocket Cloud cluster).

---

## 3. Critical Power Plug Guards
Home Hub enforces a confirmation prompt (`HTTP 409 requiresConfirmation`) before turning OFF configured critical plugs (via `~/.cluster/site-config.json` `houseProfile.criticalDevices`):
1. **`cluster-power`** — Supplies power to the Pocket Cloud Android compute cluster.
2. **`freezer-power`** — Supplies the garage freezer.
3. **`ev-charger`** — Supplies the EV charger.
4. **`workstation-power`** — Supplies home office workstation hardware.

---

## 4. Operational Notes & Troubleshooting
1. **Frigate MQTT host sync**: Ensure Frigate `config.yml` sets `mqtt.host` to the active Mosquitto singleton IP (e.g. from `clusterctl mqtt status`) rather than an old stopped Docker container hostname so `frigate/#` MQTT events stay live.
2. **Low-battery Zigbee remotes**: Watch battery telemetry in Home Hub / `mqtt-profiler` alerts for coin-cell buttons & motion sensors.
3. **Smart-light HA warnings**: Home Assistant may log harmless `Invalid color mode 'xy'` warnings for white-only Zigbee bulbs discovered via MQTT.

---

## 5. Operating Home Hub

Deploy or update across all Android `web` nodes:
```bash
./scripts/clusterctl apps deploy home-hub
```

Link a Home Assistant Long-Lived Access Token via CLI (restarts `home-hub` on Android `web` nodes):
```bash
./scripts/clusterctl apps env home-hub HA_TOKEN=<your-long-lived-token>
```
Or paste the token directly in the Home Hub UI under **Setup (`⚙`)**, which validates the token against HA and replicates it across all cluster nodes via `POST /home-hub/api/config/sync`.

---

## 6. Floor Plan & Video Tour Studio

Home Hub includes a live **Floor Plan** overlay (defaulting to a generic 2-floor demo, customizable locally via `~/.cluster/home-hub-floorplan.json` or Waymark sync) and a **Tour Studio** for uploading narrated video tours directly through the Web UI:

- **Interactive Floor Plan (`Floor Plan` tab)**:
  - Displays rooms, walls, doors, windows, stairs, furniture, and live pinned smart devices (`z2m:<name>`, `ha:<entity_id>`, `frigate:<camera>` in `Notes` + `deviceRef`).
  - **Control Mode**: Tap lights, plugs (with critical plug guard), locks, or cameras right on the map; tap rooms to open full device controls.
  - **Edit & Place Mode**: Click anywhere on the SVG canvas and drop any device from the **Unplaced Devices** sidebar, move/remove pins, add floors, or push/pull directly with Waymark via AGY MCP.
- **Video Tour & Data Extraction (`Tour Studio` tab)**:
  - **Live MQTT Sync**: Records timestamped Zigbee/HA events (`tOffsetSec`) and room waypoints while walking the house.
  - **Chunked Browser Upload**: Accepts mobile/desktop videos & photos via `<input type="file">` or drag-and-drop; extracts timestamped JPEG keyframes client-side (`<=960px`) and streams video in resilient 4 MB chunks directly to `workstation-1` (`tmp/house-tours/<sessionId>/`) without filling phone flash.
  - **AGY Multimodal Extraction**: Triggers AGY Core to inspect video + keyframes + MQTT timestamps, generate `extraction.json` + `updatedFloorplan`, and apply placements across all Android `home-hub` nodes with one click.

