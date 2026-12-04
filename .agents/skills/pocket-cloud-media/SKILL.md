---
name: pocket-cloud-media
description: Control optical discs (Disc Caster), unified media playback, durable resume positions, and seamless room-to-room target handoff across the Pocket Cloud cluster and MQTT media bus.
---

# Pocket Cloud Unified Media & Disc Caster Playbook

Use this skill for anything involving DVDs, CDs, ripped media libraries, Kodi TVs, VLC desktop, Android `ClusterBridge` casting, durable resume, or the `pocketcloud/v1/media/#` MQTT event bus.

## 1. Architecture Overview

- **Unified Event Bus (`shared/event-bus/`)**: Normalized MQTT envelope on `pocketcloud/v1/...` hosted on the active Mosquitto singleton (`:1883`, auto-discovered via cluster mDNS/peers or `MQTT_HOST`).
- **Source-Agnostic Media Core (`shared/media-core/`)**:
  - `media-model.js`: Canonical `MediaItem`, `PlaybackTarget`, `PlaybackSession`, and deterministic `ProgressRecord` keyed by SHA-256 `mediaId` / `containerId`.
  - `progress-store.js`: Durable SQLite / JSON resume tracking (15s–90% threshold before marking complete) replicated via retained MQTT `pocketcloud/v1/media/progress/<mediaId>`.
  - `media-coordinator.js`: Source-agnostic `play`, `control`, `switchTarget` (preserves exact playback timestamp across rooms/devices!), and stale-session reaping.
  - `targets/`: Auto-discovers `kodi` (JSON-RPC + event-server fallback), `vlc-desktop` (OS X/Linux), `android-bridge` (`ClusterBridge` v1.1.8+ native VLC/`MediaCastActivity`), and `browser` (SSE player).
- **Disc Caster (`apps/disc-caster`)**: Pinned to `mac-host-1:8095` (or local `site-config.json`, `/disc-caster`, direct LAN streaming without mDNS-proxy hops).

## 2. Canonical Controls

- **MCP Tool `cluster_media`**:
  - `action: "status"` → inserted SuperDrive disc, active sessions, recent resumable positions, available targets.
  - `action: "play"`, `target: "kodi:media-box-1"` (downstairs TV) or `"kodi:media-box-2"` (upstairs TV) or `"vlc:mac-host-1"` or `"browser:web"`, optional `title`, `resume: "auto" | "restart" | <sec>`, or `source: "file"`, `fileRel: "..."`.
  - `action: "control"`, `command: "pause" | "resume" | "toggle" | "stop" | "seek" | "volume" | "mute" | "chapter" | "quality"`.
  - `action: "switch_target"`, `target: "kodi:media-box-2"` → transfers active stream + current position seamlessly to another room!
  - `action: "eject"` → stops active session cleanly and ejects disc.
- **CLI**: `./scripts/clusterctl media [status|sessions|progress|targets|play|control|switch-target|eject]`
- **Knowledge Graph Shortcuts**: `./scripts/clusterctl graph run "play dvd upstairs"`

## 3. Target Naming Reference

| Target ID | Room | Device / Host |
|---|---|---|
| `kodi:media-box-1` | Downstairs (`living_room`) | Raspberry Pi 3B Kodi TV |
| `kodi:media-box-2` | Upstairs (`bedroom`) | Raspberry Pi 3B Kodi TV |
| `vlc:mac-host-1` | Downstairs (`office`) | macOS Desktop VLC |
| `browser:web` | Any | Pocket Cloud Web HLS/MP3 Player |
| `android:<nodeId>` | Any | Phone `ClusterBridge` (`MediaCastActivity`) |
